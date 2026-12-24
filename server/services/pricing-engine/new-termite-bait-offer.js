'use strict';

/**
 * What a NEW home termite bait quote sells: the yearly plan (owner 2026-12-02,
 * and 2026-12-23 for every place that makes a quote). A one-time setup per
 * station, one yearly fee, one yearly inspection. No rental and no bond.
 *
 * The one definition. Every path that starts a new termite bait request puts it
 * on the request, and the request is what gets saved. A request with no plan is
 * an older quote: the engine keeps pricing it as the quarterly program it was
 * sold as, so never default a missing plan to this when reading a saved quote.
 *
 * Commercial bait is a different service. The engine decides home or commercial
 * from the property and ignores this plan on a commercial one.
 */
const NEW_TERMITE_BAIT_OFFER = Object.freeze({ system: 'trelona', monitoringTier: 'basic', plan: 'annual_monitoring' });
const NEW_TERMITE_BAIT_CADENCE = Object.freeze({ visitsPerYear: 1, frequency: 'annual' });

const REQUEST_KEYS = ['termite', 'termiteBait', 'termite_bait'];

// The engine prices a plan name it does not sell as quarterly, so only a program it sells by that name is a choice.
const soldByName = (plan) => plan === 'quarterly'
  || (plan === 'annual_protection' && require('../../config/feature-gates').termiteAnnualPlanSelectionEnabled?.() === true);

// A new request someone else wrote (a phone model, the assistant). Measurements
// stay; the plan is ours, never the model's. `keepPlan` leaves a plan the office
// named on purpose; `plan` is the program a saved draft was sold on. A business is left alone.
function withNewTermiteBaitOffer(services, { keepPlan = false, isCommercial = false, plan = null } = {}) {
  const asked = isCommercial === true ? [] : REQUEST_KEYS.filter((key) => services?.[key]);
  if (!asked.length) return services;
  const out = { ...services };
  for (const key of asked) {
    if (plan) out[key] = { ...Object(out[key]), plan };
    if (keepPlan && soldByName(out[key].plan)) continue;
    const { ownership: _ownership, bondTerm: _bondTerm, ...rest } = Object(out[key]);
    out[key] = { ...rest, ...NEW_TERMITE_BAIT_OFFER };
  }
  return out;
}

// True when a saved quote sold home bait on the quarterly program: named, or no plan on the request at all.
function soldQuarterlyBait(estData) {
  const services = estData?.engineInputs?.services;
  return REQUEST_KEYS.some((key) => services?.[key] && (services[key].plan || 'quarterly') === 'quarterly');
}

// What a saved price line must keep so the quote still reads, replays and books as
// the yearly plan. A quarterly line has none of these and keeps its old shape.
function savedTermitePlanFields(line) {
  if (line?.service !== 'termite_bait' || line.plan !== NEW_TERMITE_BAIT_OFFER.plan) return {};
  const { plan, stationsOwnedBy, stations, setup, annualFee, pricingKnobs } = line;
  return { plan, stationsOwnedBy, stations, setup, annualFee, pricingKnobs };
}

module.exports = { NEW_TERMITE_BAIT_OFFER, NEW_TERMITE_BAIT_CADENCE, withNewTermiteBaitOffer, soldQuarterlyBait, savedTermitePlanFields };
