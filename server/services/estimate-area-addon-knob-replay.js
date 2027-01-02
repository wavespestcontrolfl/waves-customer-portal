'use strict';

/**
 * Saved area add-on price knobs for estimate replay (pricing_config key `area_addon_pricing`).
 *
 * The add-on prices are DB-authoritative and an admin can edit them. Every replay path re-runs generateEstimate under
 * whatever the constants say NOW, so without an input-level override an edit between save and view/accept would
 * re-price an ALREADY-SENT quote and then lock and bill the new amount. Same contract as the Tree & Shrub knobs
 * (estimate-tree-shrub-knob-replay.js), and shared the same way by BOTH authoritative replay paths: the public one
 * (estimate-public#savedFloorReplayOverrides) and the server-authoritative recompute
 * (admin-estimate-persistence#serverRecomputeFromEstimateData).
 *
 *  - a priced add-on row carries `pricingKnobs` (stamped by the pricer): they replay verbatim;
 *  - a priced add-on row with NO stamp predates the stamp, so it was priced with the in-code table of that time, which
 *    the seed migration 20261010110000 froze: that table replays, so a later change to a code default (the Arena spot
 *    material 1.45 -> 1.09 on 2026-11-20) never re-prices such a row (the labor rate and the drive minutes were never
 *    in the table: they replay as current at replay);
 *  - an estimate with no priced add-on row returns null (inject nothing), so fresh quotes resolve the live config.
 * Only the keys the estimate actually sold are in the signal: an add-on added later prices off the live row.
 */
const DEFAULTS = require('./pricing-engine/constants').areaAddOnPricingDefaults();
// What a row with no stamp was priced with (see above). A key added after the seed was stamped from the start; the code
// default is its fallback.
const UNSTAMPED = require('../models/migrations/20261010110000_area_addon_pricing_config').SEED;
const { areaAddOnKnobsFor } = require('./pricing-engine/area-addon-config');
const { bedWeedPlanKnobsFromRows } = require('./pricing-engine/bed-weed-plan');
const { storedAreaAddOnRows, storedStandaloneFireAntRows, storedEstimateContainer } = require('./estimate-result-container');

function hasLegacyUnsharedFireAntAddOn(estDataRaw) {
  const { isSoldAddOnRow } = require('./area-addon-limits');
  const standaloneFireAnt = storedStandaloneFireAntRows(estDataRaw)
    .filter((row) => row.pricingKnobs && typeof row.pricingKnobs === 'object' && isSoldAddOnRow(row));
  if (!standaloneFireAnt.length) return false;
  const areaAddOns = storedAreaAddOnRows(estDataRaw).filter(isSoldAddOnRow);
  if (!areaAddOns.length) return false;
  const container = storedEstimateContainer(estDataRaw);
  const parsed = typeof estDataRaw === 'string'
    ? (() => { try { return JSON.parse(estDataRaw); } catch { return null; } })()
    : (estDataRaw && typeof estDataRaw === 'object' ? estDataRaw : null);
  const meta = container?.pricingMetadata || parsed?.pricingMetadata || parsed?.result?.pricingMetadata || parsed?.engineResult?.pricingMetadata;
  if (meta?.shareFireAntVisitCharges === true) return false;
  if (meta?.shareFireAntVisitCharges === false) return true;
  if (areaAddOns.every((row) => row.carriesVisitDrive === false && row.carriesJobAdmin === false)) return false;
  return true;
}

// Every stored row of a priced area add-on, from the authoritative container (a revision's stale
// `engineResult` never supplies a knob stamp for an add-on the revision removed).
const rowAddOnKey = (row) => (typeof row?.addOnKey === 'string' && row.addOnKey)
  || (row?.service === 'area_addon_fire_ant_yard' ? 'fire_ant_yard' : null);

function pricedAddOnRows(estData) {
  // Priced by ANY amount field the booking reads (area-addon-limits isSoldAddOnRow): a row sold through `amount`, `total` or a
  // discounted field freezes its knobs too. Stamped standalone Fire Ant rows (`area_addon_fire_ant_yard`) ride the same freeze;
  // unstamped pre-unification standalone rows used the legacy $199 pricer (never the area-add-on table), so they stay out here.
  const { isSoldAddOnRow } = require('./area-addon-limits');
  const rows = [
    ...storedAreaAddOnRows(estData),
    ...storedStandaloneFireAntRows(estData)
      .filter((row) => row.pricingKnobs && typeof row.pricingKnobs === 'object')
      .map((row) => ({ ...row, addOnKey: rowAddOnKey(row) })),
  ];
  return rows.filter((row) => isSoldAddOnRow(row) && Object.prototype.hasOwnProperty.call(DEFAULTS.items, row.addOnKey));
}

function areaAddOnKnobSignalForReplay(estDataRaw) {
  const rows = pricedAddOnRows(estDataRaw);
  if (!rows.length) return null;
  const stampedRow = rows.find((row) => row.pricingKnobs && typeof row.pricingKnobs === 'object');
  const group = stampedRow ? stampedRow.pricingKnobs : UNSTAMPED;
  const items = {};
  for (const row of rows) {
    const stamp = row.pricingKnobs && typeof row.pricingKnobs === 'object' ? row.pricingKnobs : null;
    if (items[row.addOnKey] && !stamp) continue;
    const knobs = stamp ? areaAddOnKnobsFor(row.addOnKey, { ...stamp, items: { [row.addOnKey]: stamp } }) : (UNSTAMPED.items[row.addOnKey] || DEFAULTS.items[row.addOnKey]);
    items[row.addOnKey] = { materialPer1000: knobs.materialPer1000, setupMin: knobs.setupMin, minPer1000: knobs.minPer1000, tiers: knobs.tiers ? [...knobs.tiers] : null, ...(knobs.ownVisitPrices ? { ownVisitPrices: [...knobs.ownVisitPrices], addedPrices: [...knobs.addedPrices] } : {}) };
  }
  // laborRate and driveMinutes are the labor cost's two global inputs. A stamped row freezes them; a row with no stamp
  // (priced before the stamp) leaves them out, so it replays the values current at replay (its other knobs replay the in-code defaults).
  const legacyUnshared = hasLegacyUnsharedFireAntAddOn(estDataRaw);
  const savedSameTripFireAnt = storedStandaloneFireAntRows(estDataRaw)
    .some((row) => row.visitContext === 'sameTripAddOn' && row.pricingKnobs && typeof row.pricingKnobs === 'object');
  return {
    targetMargin: group.targetMargin,
    adminPerJob: group.adminPerJob,
    laborRate: group.laborRate,
    driveMinutes: group.driveMinutes,
    items,
    ...(legacyUnshared ? { shareFireAntVisitCharges: false } : {}),
    ...(savedSameTripFireAnt ? { standaloneFireAntVisitContext: 'sameTripAddOn' } : {}),
  };
}

// The saved bed weed plan's own numbers, from whichever shape its row rides in.
function bedWeedPlanKnobs(estData) {
  const container = storedEstimateContainer(estData);
  return bedWeedPlanKnobsFromRows([container?.recurring?.services, container?.results?.recurring?.services, container?.lineItems].filter(Array.isArray).flat());
}

// The input fields a replay adds: { areaAddOnPricingKnobs } for a stored estimate that sold an add-on, { bedWeedPlanKnobs } for one
// that sold the bed weed plan, else {}.
function areaAddOnReplayOverrides(estData) {
  const signal = areaAddOnKnobSignalForReplay(estData);
  const plan = bedWeedPlanKnobs(estData);
  return { ...(signal ? { areaAddOnPricingKnobs: signal } : {}), ...(plan ? { bedWeedPlanKnobs: plan } : {}) };
}

module.exports = { areaAddOnKnobSignalForReplay, areaAddOnReplayOverrides };
