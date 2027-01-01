/**
 * What a tree & shrub stop puts down, worked out for the visit card so a technician reads an amount, not a rate
 * (owner 2026-12-22: "a tech doesn't have to think. He just does"). Beds: the property's bed square feet times the
 * house rate. Palms: a round amount for each small, medium or large palm ("this doesn't have to be exact"). An amount is
 * also given in level 1 lb scoops, rounded down, so nobody weighs at the truck. The due rules are the close-out's own.
 */
const db = require('../models/db');
const logger = require('./logger');
const palmSizes = require('../../shared/palm-feed-sizes.json');
const { resolveVisitPropertyId, savedPalmSizes } = require('./property-service-areas');
const { sizingFromPropertyRow } = require('./property-sizing-sync');
const { inferTreeShrubOrdinanceZone } = require('./tree-shrub-closeout');
const { SNAPSHOT_PROGRAM_LB_PER_1000, STONEWALL, STONEWALL_LIMIT, filterTreeShrubDefaults } = require('./tree-shrub-completion-defaults');
const { isBedWeedJob } = require('../utils/bed-weed-plan-identity');
const { bedSizeOf, dueKeyFor, lastPalmCount } = require('./tree-shrub-fast-context');

// lb per 1,000 sq ft of bed: Snapshot's program rate and the 13-0-13 Waves rate, which is the county nitrogen limit.
const BED_LB_PER_1000 = { snapshot: SNAPSHOT_PROGRAM_LB_PER_1000, f13013: 7.5, stonewall: STONEWALL_LIMIT.lbPer1000 };
// A bed weed visit (the plan or the one-time job) spreads its own granules, has no palms to ask about, and always has a barrier.
const bedGranuleKey = (card) => (STONEWALL.test(card.name || '') ? 'stonewall' : dueKeyFor(card));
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

/** The visit's own property. The match needs the visit's id, customer, property, date and service address. */
async function visitProperty(visit, dbh) {
  const propertyId = visit && await resolveVisitPropertyId(visit, dbh);
  const property = propertyId && await dbh('customer_properties').where({ id: propertyId, customer_id: visit.customer_id, active: true }).first();
  return { visit, propertyId, property };
}

// What the property's history says to skip today, one answer for the card and the Complete sheet. No history read: skip them all.
const holdsFor = async ({ visit, propertyId, property }, keyed, bedBarrier, dbh) => (await filterTreeShrubDefaults({
  db: dbh, scheduled: { ...visit, property_id: propertyId }, entries: keyed, bedBarrier, zone: inferTreeShrubOrdinanceZone(property),
}).catch(() => ({ holds: keyed.map(({ name }) => ({ name, reason: 'Application history is unavailable; check before applying.' })) }))).holds;

async function dosePlan(facts, cards, dbh) {
  const bedJob = isBedWeedJob(facts.serviceType);
  const keyOf = bedJob ? bedGranuleKey : dueKeyFor;
  const keyed = cards.filter((card) => !card.addOnKey)
    .map((card) => ({ productId: String(card.id), name: card.name, treeShrubKey: keyOf(card) })).filter((card) => card.treeShrubKey);
  const at = await visitProperty(await dbh('scheduled_services').where({ id: facts.serviceId }).first(), dbh);
  const { visit, propertyId, property } = at;
  if (!property) return null;
  const sizing = sizingFromPropertyRow(property) || {};
  const beds = await bedSizeOf(property, dbh).catch(() => ({ sqft: null, confirmed: false }));
  const palms = savedPalmSizes(property);
  const scheduled = { ...visit, property_id: propertyId };
  const holds = await holdsFor(at, keyed, bedJob || facts.bedBarrier, dbh);
  return {
    beds,
    palms,
    palmsOnFile: palms ? null : (await lastPalmCount(scheduled, dbh).catch(() => null)) ?? sizing.palmCount ?? null,
    palmSizes: bedJob ? [] : palmSizes,
    doses: keyed.map(({ productId, name, treeShrubKey }) => {
      const dose = doseFor(treeShrubKey, beds.sqft, palms);
      const noBeds = dose.basis === 'beds' && beds.sqft === 0 ? 'This property has no beds.' : null;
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

// The most a label allows, lb per 1,000 sq ft: the Complete sheet asks for a second look above it.
const BED_LABEL_MAX = { snapshot: 4.6, stonewall: STONEWALL_LIMIT.maxLbPer1000 };
/** The Complete sheet's products on a bed weed plan visit: what the card says to skip is off it, and each granule has the card's own rate, bed size and pounds. */
async function withBedDoses(defaults, visit, dbh = db) {
  if (defaults.programKey !== 'bed_weeds') return defaults;
  const at = await visitProperty(visit, dbh);
  const { property } = at;
  const keyed = defaults.products.map(({ name, ...product }) => ({ name, treeShrubKey: bedGranuleKey({ name, ...product }) })).filter((entry) => entry.treeShrubKey);
  const [holds, { sqft }] = property
    ? await Promise.all([holdsFor(at, keyed, true, dbh), bedSizeOf(property, dbh).catch(() => ({ sqft: null }))]) : [[], { sqft: null }];
  const withDose = (product) => {
    const key = bedGranuleKey(product);
    return key ? { ...product, bedDose: { ratePer1000: BED_LB_PER_1000[key], maxPer1000: BED_LABEL_MAX[key], areaSqFt: sqft || null, lb: doseFor(key, sqft).lb ?? null } } : product;
  };
  return { ...defaults, holds, products: defaults.products.filter(({ name }) => !holds.some((hold) => hold.name === name)).map(withDose) };
}

module.exports = { withBedDoses, dosePlanForCard, BED_CUPS };
