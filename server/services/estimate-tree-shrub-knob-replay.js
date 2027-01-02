/**
 * Saved Tree & Shrub knob state for estimate replay.
 *
 * The v4.7 T&S knobs (shrub-density factor, routine palm-care reserve,
 * callback reserve) are DB-authoritative and mutate live pricing constants.
 * Every replay path re-runs generateEstimate under whatever the constants
 * say NOW, so without an input-level override an admin flip between save
 * and view/accept would re-price an ALREADY-SENT quote and then lock and
 * bill the new amount.
 *
 * Shared by BOTH authoritative replay paths — the public one
 * (estimate-public#extractEngineInputs) and the server-authoritative
 * recompute (admin-estimate-persistence#serverRecomputeFromEstimateData,
 * which membership-lapse reconciliation drives) — the same way
 * estimate-manual-discount-replay is shared. One home, no drift.
 *
 * Provenance rules:
 *  - stamped values (quote.pricingKnobs) replay verbatim;
 *  - a stored T&S estimate with NO stamp predates the knobs entirely, so it
 *    replays NEUTRAL — it could only ever have been priced with them off;
 *  - an estimate with no T&S line at all returns null (inject nothing), so
 *    fresh quotes keep resolving the live config.
 */

const { authoritativeMappedTermiteEnvelope } = require('./estimate-termite-program-rows');

const NEUTRAL_TREE_SHRUB_KNOBS = {
  densityFactor: 1,
  perPalmAnnual: 0,
  minutesPerPalmVisit: 0,
  largePalmFactor: 1,
  callbackReservePerVisit: 0,
  // The no-bed-signal fallback bed size every quote priced before the
  // 2026-10-05 change to 1,200 sqft. A stored T&S line with no stamped size
  // (older stamp, or no stamp at all) replays 2,000 so a sent fallback quote
  // keeps its price. Never read from the live constant.
  fallbackBedSqFt: 2000,
  // The admin-inclusive margin target every v4.6+ quote priced at before the
  // 2026-10-21 owner audit moved the live value to 0.40. A stored T&S line
  // with no stamped target replays 0.45 so a sent quote keeps its price.
  // Never read from the live constant.
  marginTarget: 0.45,
  // The inferred-input rules the same audit changed. Every pre-audit quote
  // priced a lot-based bed on the GROSS lot and backstopped missing tree
  // counts at 3/6/10; an unstamped line replays both (Codex #6398 r2).
  lotBedBasis: 'gross_lot',
  treeDensityCounts: { none: 0, light: 3, moderate: 6, heavy: 10 },
};

// The stored T&S evidence a replay can read, in every shape an estimate
// persists: raw engine lines (agent drafts, legacy saves), the Admin V2
// mapped envelope (result.results.tsMeta / ts), and the mapped commercial
// recurring row — the commercial ornamental line prices through the same
// lot-based bed basis (calculatePropertyProfile), so it is a T&S line for
// replay too; Admin V2 keeps it only as a mapped recurring row (Codex #6398 r6).
const storedResultOf = (estData) => (estData?.result && typeof estData.result === 'object' ? estData.result : (estData || {}));
const storedLineItemsOf = (estData) => {
  const result = storedResultOf(estData);
  return [
    ...(Array.isArray(result.lineItems) ? result.lineItems : []),
    ...(Array.isArray(estData?.engineResult?.lineItems) ? estData.engineResult.lineItems : []),
  ];
};
const storedTsMetaOf = (estData) => {
  const meta = storedResultOf(estData).results?.tsMeta;
  return meta && typeof meta === 'object' ? meta : null;
};
const serviceIs = (name) => (li) => (li?.service || '') === name;
// A stored result is a MAPPED ENVELOPE when it carries any of the shapes
// the server writes on save (lineItems, results, recurring.services). Its
// absence of T&S is then authoritative: a revision that removed T&S but
// left an agent draft's original engineResult behind must not replay that
// removed line's knobs onto a service the customer adds later (Codex #6398
// r20 P1).
function mappedEnvelopePresent(result) {
  return Array.isArray(result.lineItems)
    || (result.results && typeof result.results === 'object')
    || Array.isArray(result.recurring?.services);
}

function storedTreeShrubReplaySources(estData = {}) {
  const result = storedResultOf(estData);
  const mappedLineItems = Array.isArray(result.lineItems) ? result.lineItems : [];
  const mappedRows = Array.isArray(result.recurring?.services) ? result.recurring.services : [];
  const mappedCommercial = mappedRows.find(serviceIs('commercial_tree_shrub')) || null;
  // Admin V2 persists ONLY the mapped legacy envelope (result.results.ts /
  // tsMeta) with no raw lineItems, so the mapped stamp is a first-class
  // source here — without it those quotes would replay off live knobs.
  const tsMeta = storedTsMetaOf(estData);
  const hasMappedTs = !!tsMeta || (Array.isArray(result.results?.ts) && result.results.ts.length > 0);
  const mappedTsLine = mappedLineItems.find(serviceIs('tree_shrub'))
    || mappedLineItems.find(serviceIs('commercial_tree_shrub'))
    || mappedCommercial;
  // The raw engineResult is consulted only when NO mapped envelope exists
  // (an agent draft that was never saved through the mapper).
  const rawLineItems = mappedEnvelopePresent(result) ? [] : storedLineItemsOf(estData);
  const tsLine = mappedTsLine
    || rawLineItems.find(serviceIs('tree_shrub'))
    || rawLineItems.find(serviceIs('commercial_tree_shrub'))
    || null;
  return { tsLine, tsMeta, hasMappedTs, mappedCommercial };
}

// The stamped density table, or the pre-stamp 3/6/10 table when the stamp
// has none or carries a malformed entry (never a partial table).
function replayTreeDensityCounts(table) {
  if (!table || typeof table !== 'object') return { ...NEUTRAL_TREE_SHRUB_KNOBS.treeDensityCounts };
  const out = {};
  for (const key of ['none', 'light', 'moderate', 'heavy']) {
    const n = Number(table[key]);
    if (!Number.isInteger(n) || n < 0) return { ...NEUTRAL_TREE_SHRUB_KNOBS.treeDensityCounts };
    out[key] = n;
  }
  return out;
}

// Every knob a stamp carries replays verbatim; a key the stamp predates
// replays the neutral value that quote could only have priced under.
function knobsFromTreeShrubStamp(stamped) {
  const pick = (key) => {
    const n = Number(stamped[key]);
    return Number.isFinite(n) ? n : NEUTRAL_TREE_SHRUB_KNOBS[key];
  };
  return {
    densityFactor: pick('densityFactor'),
    perPalmAnnual: pick('perPalmAnnual'),
    minutesPerPalmVisit: pick('minutesPerPalmVisit'),
    // A stamp from before the large-palm factor existed priced no large
    // palms, so neutral 1 replays it exactly.
    largePalmFactor: pick('largePalmFactor'),
    callbackReservePerVisit: pick('callbackReservePerVisit'),
    // A stamp from before the fallback size became a knob priced 2,000;
    // pick() falls back to that neutral value when the key is absent.
    fallbackBedSqFt: pick('fallbackBedSqFt'),
    // A stamp from before the margin target became a knob priced 0.45.
    marginTarget: pick('marginTarget'),
    // Pre-stamp lines priced the gross lot and the 3/6/10 table.
    lotBedBasis: stamped.lotBedBasis === 'open_parcel' ? 'open_parcel' : NEUTRAL_TREE_SHRUB_KNOBS.lotBedBasis,
    treeDensityCounts: replayTreeDensityCounts(stamped.treeDensityCounts),
  };
}

function treeShrubKnobSignalForReplay(estData = {}) {
  const { tsLine, tsMeta, hasMappedTs, mappedCommercial } = storedTreeShrubReplaySources(estData);
  if (!tsLine && !hasMappedTs) return null;
  // The MAPPED stamp wins. A save/revision replaces estimateData.result with
  // the freshly mapped server result but leaves an agent draft's original
  // raw engineResult in place, so the raw line can be older than the
  // authoritative columns the revision just wrote. Preferring it would
  // replay superseded knob values and charge a total the stored result
  // disagrees with.
  // The mapped commercial row's stamp wins over a retained raw line the same
  // way tsMeta does: a revision rewrites result.recurring but can leave an
  // older engineResult line behind (Codex #6398 r7).
  const stamped = (tsMeta && tsMeta.pricingKnobs)
    || (mappedCommercial && mappedCommercial.pricingKnobs)
    || (tsLine && tsLine.pricingKnobs);
  if (!stamped || typeof stamped !== 'object') return { ...NEUTRAL_TREE_SHRUB_KNOBS };
  return knobsFromTreeShrubStamp(stamped);
}

// ── Termite station cost (plan 2026-09-03 §A1) ───────────────────────────
// The Trelona station cost moved 22.05 → 24.00 on 2026-09-09 and, once
// catalog-linked, moves whenever the approved vendor price does. Every
// replay path re-runs generateEstimate under the LIVE value, so without an
// input-level override a sent $610 install would re-price to $653 on
// revisit / accept and the options sheet would fail closed on the drift.
// Same contract as the T&S knobs above, one home for both replay paths:
//  - a stamped line (pricingKnobs.stationCost) replays verbatim;
//  - a stored termite line with NO stamp predates the stamp, so it could
//    only have been priced at the pre-A1 constant for its system — that
//    constant is kept HERE as the no-stamp default (never read from the
//    live constants, which have moved on);
//  - no termite line anywhere → null (fresh quotes resolve the live value).
const PRE_STAMP_TERMITE_STATION_COST = Object.freeze({
  trelona: 22.05, // Apr 2026 wholesale ($352.80 / 16), the value every unstamped quote priced under
  advance: 13.16,
});
// An UNSTAMPED row can also be a post-A1 client-fallback save (the Admin V1
// estimator stamps since A1, but a row saved by a client bundle cached from
// before this deploy would not), so the stored RESULT is consulted — against
// the era table below — before the pre-stamp default applies.
// Per-station labor-material + misc buildup as it has stood since Apr 2026,
// and the install multiplier — the reader must not read live constants.
const TERMITE_INSTALL_BUILDUP = Object.freeze({ laborMaterial: 5.25, misc: 0.75, multiplier: 1.45 });
// Every (station cost, multiplier) era an unstamped quote can have priced
// under, newest first — including the pre-April-2026 era
// (20260428000004: Advance $14 / Trelona $24 at 1.75×) so an old Advance
// row is not forced onto today's constants (codex #4313 P1). The FIRST era
// that reproduces the stored install exactly wins.
const TERMITE_INSTALL_ERAS = Object.freeze({
  trelona: [
    { stationCost: 24.00, installMultiplier: 1.45 },
    { stationCost: 22.05, installMultiplier: 1.45 },
    { stationCost: 24.00, installMultiplier: 1.75 },
  ],
  advance: [
    { stationCost: 13.16, installMultiplier: 1.45 },
    { stationCost: 14.00, installMultiplier: 1.75 },
  ],
});
const KNOWN_TERMITE_MULTIPLIERS = Object.freeze([1.45, 1.75]);
// A pre-stamp environment may also have carried an ADMIN-TUNED station cost
// (the migration preserves anything other than the retired 22.05), so two
// more sources of evidence are consulted before the default: a raw line's
// persisted materialCost (stations × (cost + buildup)) pins the cost to a
// cent, and a mapped envelope's install inverts exactly under the stored
// modifiers. Each is accepted only when it reproduces the stored install
// and sits in a plausible hardware band (codex #4313 r3/r4/r5 P1).
const PLAUSIBLE_STATION_COST = Object.freeze({ min: 5, max: 80 });
function unstampedTermiteInstallBasis(system, stations, storedInstall, storedMaterialCost, modifiers) {
  const eras = TERMITE_INSTALL_ERAS[system];
  if (!eras) return null;
  const legacy = { stationCost: PRE_STAMP_TERMITE_STATION_COST[system], installMultiplier: TERMITE_INSTALL_BUILDUP.multiplier };
  const n = Number(stations);
  const install = Math.round(Number(storedInstall));
  if (!(n > 0) || !(install > 0)) return legacy;
  const buildup = TERMITE_INSTALL_BUILDUP.laborMaterial + TERMITE_INSTALL_BUILDUP.misc;
  const mult = modifiers ? modifiers.mult : 1;
  const adj = modifiers ? modifiers.adj : 0;
  // The install formula under the stored modifiers (neutral when unknown —
  // then only a known era can match exactly).
  const priced = (cost, multiplier) => Math.round(n * (cost + buildup) * multiplier * mult + adj);
  const plausible = (cost, multiplier) => cost >= PLAUSIBLE_STATION_COST.min && cost <= PLAUSIBLE_STATION_COST.max && priced(cost, multiplier) === install;
  const era = eras.find((e) => priced(e.stationCost, e.installMultiplier) === install);
  if (era) return { ...era };
  const material = Number(storedMaterialCost);
  if (material > 0) {
    const derived = Math.round((material / n - buildup) * 100) / 100;
    const multiplier = KNOWN_TERMITE_MULTIPLIERS.find((m) => plausible(derived, m));
    if (multiplier) return { stationCost: derived, installMultiplier: multiplier };
  }
  if (modifiers) {
    for (const multiplier of KNOWN_TERMITE_MULTIPLIERS) {
      const inverted = Math.round(((install - adj) / (n * multiplier * mult) - buildup) * 10000) / 10000;
      if (plausible(inverted, multiplier)) return { stationCost: inverted, installMultiplier: multiplier };
    }
  }
  return legacy;
}

// The install modifiers the stored quote priced under, decided by the
// engine's own deriveModifiers from the persisted inputs (engineInputs /
// inputs / engineRequest.profile). null when no inputs are stored (no
// evidence → never invert) or the stored shapes disagree.
function storedTermiteModifiers(estData = {}) {
  const { deriveModifiers } = require('./pricing-engine/modifiers');
  const profiles = [estData?.engineInputs, estData?.inputs, estData?.engineRequest?.profile]
    .filter((p) => p && typeof p === 'object');
  if (!profiles.length) return null;
  const seen = profiles.map((profile) => {
    const m = deriveModifiers(profile);
    return { mult: Number(m.termiteConstructionMult) || 1, adj: Number(m.termiteFoundationAdj) || 0 };
  });
  const agree = seen.every((m) => m.mult === seen[0].mult && m.adj === seen[0].adj);
  return agree ? seen[0] : null;
}

// Representation normalization: the stored termite result, whichever shape
// the estimate persisted it in. The MAPPED envelope (results.tmBait — the
// only shape Admin V2 saves) wins over a raw line for the same reason tsMeta
// wins above. Returns null when no termite result exists anywhere.
function firstDefined(...values) {
  for (const value of values) if (value != null) return value;
  return undefined;
}
function termiteRawLine(estData) {
  const result = estData && typeof estData.result === 'object' ? estData.result : estData;
  const lineItems = [
    ...(Array.isArray(result && result.lineItems) ? result.lineItems : []),
    ...(Array.isArray(estData && estData.engineResult && estData.engineResult.lineItems) ? estData.engineResult.lineItems : []),
  ];
  return lineItems.find((li) => li && li.service === 'termite_bait') || null;
}
function storedTermiteResult(estData = {}) {
  const line = termiteRawLine(estData);
  const mapped = authoritativeMappedTermiteEnvelope(estData);
  if (!line && !mapped) return null;
  const m = mapped || {};
  const r = line || {};
  const install = r.installation || {};
  const system = String(firstDefined(m.selectedSystem, m.system, r.selectedSystem, r.system, 'trelona')).toLowerCase();
  // A mapped result supersedes any retained raw draft. Its missing plan or
  // stamp cannot inherit an older annual request from engineResult.
  const storedPlan = String((mapped
    ? firstDefined(m.plan, m.pricingKnobs?.plan)
    : firstDefined(r.plan, r.pricingKnobs?.plan)) || '').toLowerCase();
  // The Admin V1 envelope carries BOTH installs (ai = Advance, ti =
  // Trelona); the stored system decides which one this quote sold
  // (codex #4313 r9 P0). Only the other is a fallback when the sold one
  // is absent (older single-system envelopes).
  const mappedInstall = system === 'advance' ? firstDefined(m.ai, m.ti) : firstDefined(m.ti, m.ai);
  return {
    stamp: (mapped ? m.pricingKnobs : r.pricingKnobs) || null,
    // Stored-result evidence owns program identity. Leave older rows without
    // a program stamp alone: they predate annual-plan requests, while every
    // priced quote created by this lane persists quarterly or annual here.
    plan: ['annual_protection', 'annual_monitoring', 'quarterly'].includes(storedPlan) ? storedPlan : null,
    planTerms: (mapped ? m.planTerms : r.planTerms) || null,
    planLabel: (mapped ? m.planLabel : r.planLabel) || null,
    system,
    stations: firstDefined(m.sta, r.stations),
    install: firstDefined(mappedInstall, install.retailValue, install.price),
    materialCost: install.materialCost,
    modifiers: storedTermiteModifiers(estData),
  };
}

// Mosquito misting system quote-time snapshot (GATE_MOSQUITO_MISTING; same contract as the termite stamp). The priced
// plan row (mapped recurring row or raw engine line) carries `pricingKnobs`; they replay verbatim so a later pricing_config
// edit cannot move a sent quote. Returns the stamp when it carries finite tierPrice / planMonthly / refillPrice, else null
// (no misting row, or an unstamped one: the live config prices it, like a fresh quote).
function mistingKnobSignalForReplay(estData = {}) {
  const { storedMistingRows } = require('./estimate-result-container');
  const rows = storedMistingRows(estData).filter((row) => row.service === 'mosquito_misting' || row.service === 'mosquito_misting_installation');
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  for (const row of rows) {
    const k = row.pricingKnobs;
    if (k && typeof k === 'object' && !Array.isArray(k) && finite(k.tierPrice) && finite(k.planMonthly) && finite(k.refillPrice)) return { ...k };
  }
  return null;
}

// Pre-slab termiticide container cost (owner 2026-11-18: the bifenthrin bottle became LESCO Crosscheck Plus, $41.57 / 96 oz to
// $30.90 / 128 oz). The pre-slab price is cost-plus on the product's container cost, which pricing_config and its catalog link
// move, and every replay path re-runs generateEstimate under the LIVE value: without this a sent slab quote would re-price on
// revisit or accept. Same contract as the misting stamp: the stored pre-slab row keeps the product it quoted and the container
// cost it priced with (containerCost: the raw line's, and the mapped item's since the pre-push audit at the eighth push), and they
// replay for that product. A mapped item saved before then has only fullContainerProductCost / containersRequired, both in cents:
// their quotient, to the cent, is the cost exactly when the cost had whole cents, and a cost with fractional cents cannot be
// recovered from them. Every pre-slab container cost production has held had whole cents (read-only read, 2026-11-20: all 64
// values in its audit history since 2026-06-22, and every stored row that derives one). No stored row, or none with a finite cost
// basis: null (the live config prices it, like a fresh quote).
// A stored figure counts only when the row holds one: Number(null), Number('') and Number(false) are all 0, and a blank trench
// surcharge read as a confirmed $0 would keep today's surcharge off a replayed line (pre-push audit 17).
function storedFigure(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}
function preSlabRowContainerCost(row) {
  const direct = storedFigure(row.containerCost);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const full = storedFigure(row.fullContainerProductCost);
  const containers = storedFigure(row.containersRequired);
  return Number.isFinite(full) && full > 0 && Number.isInteger(containers) && containers > 0
    ? Math.round((full / containers) * 100) / 100
    : NaN;
}
function preSlabTermiticideKnobSignalForReplay(estData = {}) {
  const { storedPreSlabTermiticideRows } = require('./estimate-result-container');
  for (const row of storedPreSlabTermiticideRows(estData)) {
    const productKey = String(row.productKey || '').trim().toLowerCase();
    const containerOz = storedFigure(row.containerOz);
    const containerCost = preSlabRowContainerCost(row);
    if (productKey && Number.isFinite(containerOz) && containerOz > 0 && Number.isFinite(containerCost) && containerCost > 0) {
      return { productKey, containerCost, containerOz };
    }
  }
  return null;
}

// Pre-slab large-slab rules era (GATE_PRESLAB_LARGE_RULES, owner 2026-12-02):
// tri-state contract — true/false when the estimate holds a stored pre-slab row
// (or a frozen snapshot stamp), null when it never priced pre-slab so a later
// added pre-slab line takes the live gate.
function preSlabLargeRulesSignalForReplay(estData = {}) {
  const { storedPreSlabTermiticideRows } = require('./estimate-result-container');
  const rows = storedPreSlabTermiticideRows(estData);
  if (rows.length > 0) {
    return rows.some((row) => row.preSlabLargeRules === true);
  }
  if (typeof estData?.sendSnapshot?.preSlabLargeRules === 'boolean') {
    return estData.sendSnapshot.preSlabLargeRules;
  }
  return null;
}

// Trench product surcharge (the same bottle swap). Trenching prices per linear foot with the included chemistry (Taurus) in the
// install price and charges a product only for its cost above that: the surcharge. A bottle that costs more per finished gallon
// than the included one (a lower configured Taurus cost, the high rate) carries one, so the swap can move it, and every replay
// re-runs the engine under the LIVE costs. The stored trench row keeps the product, rate, product oz and the surcharge it priced;
// they replay, and the engine keeps that surcharge when it prices the same product, rate and product oz. No stored row naming
// all four: null (the live config prices it, like a fresh quote).
function trenchingKnobSignalForReplay(estData = {}) {
  const { storedTrenchingRows } = require('./estimate-result-container');
  for (const row of storedTrenchingRows(estData)) {
    const productKey = String(row.productKey || '').trim().toLowerCase();
    const applicationRate = String(row.applicationRate || '').trim().toLowerCase();
    const productOz = storedFigure(row.productOz);
    const productSurcharge = storedFigure(row.productSurcharge);
    if (productKey && applicationRate && Number.isFinite(productOz) && productOz > 0
      && Number.isInteger(productSurcharge) && productSurcharge >= 0) {
      return { productKey, applicationRate, productOz, productSurcharge };
    }
  }
  return null;
}

// The renewal terms and the treatment depth a stored trench line priced with. The starting depth went from 0.5 ft to 1 ft (owner
// 2026-12-23, new quotes only), so an input saved without a depth replays its line's. A line with no depth multiplier predates the
// depth price: it replays at 0.5 ft, the 1.0 multiplier it was sold at, whatever depth it printed.
function trenchingRenewalSignalForReplay(estData = {}) {
  const { storedTrenchingRows } = require('./estimate-result-container');
  for (const row of storedTrenchingRows(estData)) {
    const renewalPrice = positiveOrNull(row.annualRenewalOffer?.annualPrice);
    return {
      annualRenewalOptIn: Boolean(row.annualRenewalOffer),
      trenchDepthFt: (row.trenchDepthPriceMultiplier && positiveOrNull(row.trenchDepthFt)) || 0.5,
      ...(renewalPrice ? { annualRenewalPrice: renewalPrice } : {}),
    };
  }
  return null;
}

// Bora-Care quote-time knobs (owner 2026-11-27): wiring the DB's snake_case
// Bora-Care settings (`bc_gal`, `bc_cov`, `bc_equip`, `margin_divisor`,
// `min_job_price`, `surface_labor_sqft_per_hr`) changes live Bora-Care prices.
// Stamped quotes replay verbatim; unstamped Bora-Care rows predate the fix and
// replay the exact pre-fix in-code defaults so adding another service or
// revising an existing quote never shifts its quoted Bora-Care base price.
const PRE_SNAKE_CASE_BORACARE_KNOBS = Object.freeze({
  galCost: 91.98,
  coverage: 275,
  equipCost: 17.50,
  marginDivisor: 0.45,
  minJobPrice: 150,
  surfaceLaborSqFtPerHour: 640,
  laborRate: 35,
  annualRenewalOptIn: false,
});

const positiveOrNull = (v) => {
  const n = storedFigure(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function firstFiniteVal(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v;
  return undefined;
}

const plainRecord = (value) => (value && typeof value === 'object' ? value : {});

function translateStoredV2Request(estData) {
  const req = estData?.engineRequest;
  if (!req || typeof req !== 'object' || !req.profile) return null;
  try {
    const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
    const selected = Array.isArray(req.selectedServices) ? req.selectedServices : [];
    const withBoraCare = selected.includes('BORACARE') ? selected : [...selected, 'BORACARE'];
    return translateV2CallToV1Input(req.profile, withBoraCare, req.options || {});
  } catch {
    return null;
  }
}

function boraCareStoredInputs(estData) {
  const translated = !estData?.engineInputs ? translateStoredV2Request(estData) : null;
  const primary = estData?.engineInputs || translated || estData?.engineRequest || estData?.inputs;
  if (!primary || typeof primary !== 'object') return null;
  const raw = plainRecord(estData?.inputs);
  const reqOpts = plainRecord(estData?.engineRequest?.options);
  const svc = primary.services?.boraCare || primary.services?.bora_care || reqOpts.boraCare || reqOpts.bora_care;
  return { primary, raw, reqOpts, opts: plainRecord(svc) };
}

function boraCareScopeFromInputs(primary, opts, extra = {}) {
  const { resolveBoraCareSqFt, resolveBoraCareSurfaceSqFt } = require('./pricing-engine/service-pricing');
  const attic = resolveBoraCareSqFt(primary, opts);
  const surface = resolveBoraCareSurfaceSqFt(primary, {
    ...opts,
    surfaceLinearFt: firstFiniteVal(
      opts.surfaceLinearFt, opts.wallLinearFt,
      extra.boracareSurfaceLinearFt, extra.boraCareSurfaceLinearFt, extra.surfaceLinearFt,
      primary.boraCareSurfaceLinearFt, primary.boracareSurfaceLinearFt, primary.boraCareWallLinearFt,
    ),
    surfaceHeightFt: firstFiniteVal(
      opts.surfaceHeightFt, opts.wallHeightFt,
      extra.boracareSurfaceHeightFt, extra.boraCareSurfaceHeightFt, extra.surfaceHeightFt,
      primary.boraCareSurfaceHeightFt, primary.boracareSurfaceHeightFt, primary.boraCareWallHeightFt,
    ),
  });
  const legacyBcSqFt = positiveOrNull(firstFiniteVal(
    primary.boracareSqft, primary.boraCareSqft, primary.bcSqft, primary.bcSqFt,
    extra.boracareSqft, extra.boraCareSqft, extra.bcSqft,
    opts.boracareSqft, opts.bcSqft, opts.bcSqFt,
  ));
  return {
    pinnedAtticSqFt: attic.value !== null ? attic.value : legacyBcSqFt,
    pinnedSurfaceSqFt: surface.surfaceSqFt > 0 ? surface.surfaceSqFt : null,
  };
}

function boraCareStoredScope(row, estData) {
  if (row.atticSqFt !== undefined || row.surfaceSqFt !== undefined) {
    return {
      pinnedAtticSqFt: positiveOrNull(row.atticSqFt),
      pinnedSurfaceSqFt: positiveOrNull(row.surfaceSqFt),
    };
  }
  const stored = boraCareStoredInputs(estData);
  if (!stored) return {};
  const scope = boraCareScopeFromInputs(stored.primary, stored.opts, { ...stored.raw, ...stored.reqOpts });
  return scope.pinnedAtticSqFt !== null || scope.pinnedSurfaceSqFt !== null ? scope : {};
}

function stampedBoraCareKnobs(rows) {
  for (const row of rows) {
    const k = row.pricingKnobs;
    if (!k || typeof k !== 'object' || Array.isArray(k)) continue;
    if (positiveOrNull(k.galCost) && positiveOrNull(k.coverage) && positiveOrNull(k.marginDivisor)) {
      return { ...PRE_SNAKE_CASE_BORACARE_KNOBS, ...k };
    }
  }
  return null;
}

function pinnedBoraCareKnobs(rows, estData) {
  for (const row of rows) {
    if (row.quoteRequired || row.requiresCustomQuote) continue;
    const pinnedPrice = positiveOrNull(row.priceBeforeDiscount) || positiveOrNull(row.price);
    if (pinnedPrice !== null) {
      return {
        ...PRE_SNAKE_CASE_BORACARE_KNOBS,
        pinnedPrice: Math.round(pinnedPrice * 100) / 100,
        ...boraCareStoredScope(row, estData),
      };
    }
  }
  return null;
}

function boraCareKnobSignalForReplay(estData = {}) {
  const { storedBoraCareRows } = require('./estimate-result-container');
  const rows = storedBoraCareRows(estData);
  if (!rows.length) return null;
  return stampedBoraCareKnobs(rows) || pinnedBoraCareKnobs(rows, estData) || { ...PRE_SNAKE_CASE_BORACARE_KNOBS };
}

function validFoamStamp(k) {
  if (!k || typeof k !== 'object' || Array.isArray(k)) return null;
  const canCost = positiveOrNull(k.canCost);
  const bitsCost = storedFigure(k.bitsCost);
  const marginDivisor = storedFigure(k.marginDivisor);
  const laborRate = positiveOrNull(k.laborRate);
  if (!canCost || !Number.isFinite(bitsCost) || bitsCost < 0 || !Number.isFinite(marginDivisor) || marginDivisor <= 0 || marginDivisor >= 1 || !laborRate) {
    return null;
  }
  return { ...k };
}

function foamKnobSignalForReplay(estData = {}) {
  const { storedFoamDrillRows } = require('./estimate-result-container');
  const rows = storedFoamDrillRows(estData);
  for (const row of rows) {
    const stamp = validFoamStamp(row.pricingKnobs);
    if (stamp) return stamp;
  }
  // Legacy unstamped Spot Foam rows predate GATE_FOAM_SPOT_FLOOR_225 (had floor: 0).
  // Pin the historical $0 floor on replay so enabling the gate never shifts a saved $182 quote to $225.
  if (rows.length > 0) return { floor: 0 };
  return null;
}

function foamRecurringKnobSignalForReplay(estData = {}) {
  const { storedFoamRecurringRows } = require('./estimate-result-container');
  for (const row of storedFoamRecurringRows(estData)) {
    const stamp = validFoamStamp(row.pricingKnobs);
    if (stamp) return stamp;
  }
  return null;
}

// Lawn Plugging V2 era + knob stamp (GATE_TURF_PRICING_V2, owner 2026-12-02):
// tri-state contract — true (+ stamped knobs) when stored plugging rows carry pluggingV2: true,
// false when stored plugging rows predate V2, null when the estimate holds no plugging row so
// a newly added plugging line follows the live gate.
function pluggingReplayOverrides(estData = {}) {
  const { storedPluggingRows } = require('./estimate-result-container');
  const rows = storedPluggingRows(estData);
  if (!rows.length) {
    return { pluggingV2Replay: undefined, pluggingPricingKnobs: undefined };
  }
  const v2Row = rows.find((row) => row.pluggingV2 === true);
  if (!v2Row) {
    return { pluggingV2Replay: false, pluggingPricingKnobs: undefined };
  }
  const knobs = v2Row.pricingKnobs && typeof v2Row.pricingKnobs === 'object' ? { ...v2Row.pricingKnobs } : undefined;
  return { pluggingV2Replay: true, pluggingPricingKnobs: knobs };
}

// Termiticide and wood-treatment pins as engine-input overrides: only the ones the stored rows carry, so Object.assign adds nothing else.
function termiticideReplayOverrides(estData = {}) {
  const preSlab = preSlabTermiticideKnobSignalForReplay(estData);
  const preSlabLargeRules = preSlabLargeRulesSignalForReplay(estData);
  const trenching = trenchingKnobSignalForReplay(estData);
  const trenchingRenewal = trenchingRenewalSignalForReplay(estData);
  const boraCare = boraCareKnobSignalForReplay(estData);
  const foam = foamKnobSignalForReplay(estData);
  const foamRecurring = foamRecurringKnobSignalForReplay(estData);
  return {
    ...(preSlab ? { preSlabTermiticidePricingKnobs: preSlab } : {}),
    ...(typeof preSlabLargeRules === 'boolean' ? { preSlabLargeRulesReplay: preSlabLargeRules } : {}),
    ...(trenching ? { trenchingTermiticidePricingKnobs: trenching } : {}),
    ...(trenchingRenewal ? { trenchingRenewalReplay: trenchingRenewal } : {}),
    ...(boraCare ? { boraCarePricingKnobs: boraCare } : {}),
    // Always explicit (even undefined) so unstamped rows clear any browser-supplied copy.
    foamPricingKnobs: foam || undefined,
    foamRecurringPricingKnobs: foamRecurring || undefined,
  };
}

// Every install knob a stamped line carries replays verbatim (codex #4313
// r5 P1: a later multiplier / buildup / floor edit must not move a sent
// install either); an unstamped line replays the pre-stamp values of those
// knobs, which never changed before the stamp existed.
const PRE_STAMP_TERMITE_INSTALL_KNOBS = Object.freeze({
  laborMaterial: TERMITE_INSTALL_BUILDUP.laborMaterial,
  misc: TERMITE_INSTALL_BUILDUP.misc,
  installMultiplier: TERMITE_INSTALL_BUILDUP.multiplier,
  minStations: 8,
});
// The county wall length a quote counted its stations on. No stored length = the
// quote was priced another way and replays that way; it is never looked up.
function storedBaitLengthKnob(stamp) {
  const baitLength = require('./pricing-engine/termite-bait-length').keptBaitLength(stamp?.baitLength);
  return baitLength ? { baitLength } : {};
}

// The saved quote's termite bait line: { baitLength? }, or null when it has none.
function savedBaitLine(storedEstimateData) {
  const stored = storedEstimateData && storedTermiteResult(storedEstimateData);
  return stored ? storedBaitLengthKnob(stored.stamp) : null;
}

// Absent on a quote counted before the 20 ft rule (owner 2026-12-24): the engine then keeps its old spacing.
function storedSpacingKnobs(stamp) {
  return Number(stamp.spacingFt) > 0 ? { spacingFt: Number(stamp.spacingFt), lineAllowanceFt: Number(stamp.lineAllowanceFt) || 0 } : {};
}

// A quote that kept only its inputs and asks for termite bait was sold before the 20 ft rule, the same reading as the
// 2026-11-28 termite discount stamp: an empty snapshot keeps its old spacing and pins nothing else.
function inputsOnlyTermiteKnobs(estData) {
  const kept = require('./estimate-result-container').storedEstimateContainer(estData);
  // Plan rows alone (no tmBait, no engine line) are a sold termite line in the oldest shape.
  const sold = kept?.recurring?.services;
  if (Array.isArray(sold) && sold.some((row) => row?.service === 'termite_bait' || /termite bait/i.test(row?.name || ''))) return {};
  if (kept && require('./estimate-pricing-audit').hasPricedLines(kept)) return null; // an empty placeholder holds no prices
  return require('./estimate-floor-signal-replay').storedRequestsTermiteBait(estData) ? {} : null;
}

function termiteKnobSignalForReplay(estData = {}) {
  const stored = storedTermiteResult(estData);
  if (!stored) return inputsOnlyTermiteKnobs(estData);
  const stamp = stored.stamp && typeof stored.stamp === 'object' ? stored.stamp : null;
  const stampedCost = stamp ? Number(stamp.stationCost) : NaN;
  if (Number.isFinite(stampedCost) && stampedCost > 0) {
    const knob = (key) => (Number.isFinite(Number(stamp[key])) ? Number(stamp[key]) : PRE_STAMP_TERMITE_INSTALL_KNOBS[key]);
    const planKnobs = (stored.plan === 'annual_protection' || stored.plan === 'annual_monitoring')
      ? {
        // Verbatim: the engine checks each one and gives a missing key the code default (setup: flat).
        plan: stored.plan, setupPerStation: stamp.setupPerStation,
        setupFirstStations: stamp.setupFirstStations, setupPerStationAfter: stamp.setupPerStationAfter,
        annualBase: stamp.annualBase, annualStep: stamp.annualStep,
        bracketStations: stamp.bracketStations, bracketFloor: stamp.bracketFloor,
        ...(stored.plan === 'annual_protection' ? {
          coverageMonths: stored.planTerms?.coverageMonths, visitsPerYear: stored.planTerms?.visitsPerYear,
          label: stored.planLabel,
        } : {}),
      }
      : (stored.plan === 'quarterly' ? { plan: 'quarterly' } : {});
    return {
      system: String(stamp.system || stored.system).toLowerCase(),
      stationCost: stampedCost,
      laborMaterial: knob('laborMaterial'),
      misc: knob('misc'),
      installMultiplier: knob('installMultiplier'),
      minStations: knob('minStations'),
      ...storedBaitLengthKnob(stamp),
      ...storedSpacingKnobs(stamp),
      // The annual plan's own constants replay from day one (plan §A2).
      ...planKnobs,
    };
  }
  const basis = unstampedTermiteInstallBasis(stored.system, stored.stations, stored.install, stored.materialCost, stored.modifiers);
  return basis && Number.isFinite(basis.stationCost)
    ? {
      system: stored.system,
      ...(stored.plan ? { plan: stored.plan } : {}),
      ...PRE_STAMP_TERMITE_INSTALL_KNOBS,
      stationCost: basis.stationCost,
      installMultiplier: basis.installMultiplier,
    }
    : null;
}

// Stored-result palm provenance for translator-based replays (v4.8, pre-push
// r2 P0). translateV2CallToV1Input now promotes a property-level palm count
// (typed inventory, else a trusted vision estimate) onto services.treeShrub
// so the per-palm terms price — but every persisted Admin-V2 engineRequest
// saved before that carried palms at the PROPERTY level only, and its stored
// T&S line priced NO service-line palms (tsMeta.palmCountSource 'property' /
// 'none', or a pre-stamp tsMeta with no key at all). Replaying such a request
// through the new translator would raise an already-sent quote and later bill
// the new amount. Same evidence rule as resolveStoredPestPricingVersion: the
// STORED RESULT says how the job was sold.
//   'service_line' — the stored line priced service-line palms: keep them;
//   'legacy'       — a stored T&S line with no service-line palms: strip the
//                    promoted count so the replay reprices the SAME job;
//   null           — no stored T&S line (fresh quote / service just added):
//                    the translator output stands.
function treeShrubPalmProvenanceForReplay(estData = {}) {
  const result = storedResultOf(estData);
  const tsLine = storedLineItemsOf(estData).find(serviceIs('tree_shrub'));
  const tsMeta = storedTsMetaOf(estData);
  const hasMappedTs = !!tsMeta || (Array.isArray(result.results?.ts) && result.results.ts.length > 0);
  if (!tsLine && !hasMappedTs) return null;
  // The MAPPED envelope is authoritative and EXCLUSIVE whenever it exists
  // (see the knob signal above for why): a revision replaces result but
  // leaves an agent draft's original raw engineResult in place, so a raw
  // line marked service_line can be older than mapped columns that priced
  // no service-line palms — falling through to it would re-promote the
  // count on replay (pre-push r5 P0). A mapped envelope with no palm stamp
  // (pre-v4.7 tsMeta, or ts rows alone) is a legacy line; the raw line is
  // consulted only when there is no mapped result at all.
  const source = hasMappedTs
    ? ((tsMeta && tsMeta.palmCountSource) || null)
    : ((tsLine && tsLine.palmCountSource) || null);
  return source === 'service_line' ? 'service_line' : 'legacy';
}

// Mutates a TRANSLATED v1 input in place: drops the promoted service-line
// palm count when the stored result proves the job was sold without one.
function applyTreeShrubPalmReplay(v1Input, estData = {}) {
  const treeShrub = v1Input?.services?.treeShrub;
  if (!treeShrub || typeof treeShrub !== 'object' || treeShrub.palmCount === undefined) return v1Input;
  if (treeShrubPalmProvenanceForReplay(estData) === 'legacy') {
    delete treeShrub.palmCount;
    // Large palms are a subset of the palm count; they go with it.
    delete treeShrub.largePalmCount;
  }
  return v1Input;
}

const lowerToken = (v) => String(v || '').trim().toLowerCase();
const matchesOptionalToken = (stored, next) => !stored || !next || stored === next;
const matchesOptionalNumber = (stored, next) => !Number.isFinite(stored) || next === stored;

function storedMistingLayout(row) {
  const knobs = plainRecord(row.pricingKnobs);
  const mist = plainRecord(row.misting);
  const refill = plainRecord(row.refill || mist.refill);
  return {
    nozzles: positiveOrNull(firstFiniteVal(row.nozzles, mist.nozzles)),
    tier: lowerToken(row.tier || mist.tier || knobs.tier),
    sol: lowerToken(row.solution || mist.solution || refill.solution || knobs.refillSolution),
    risers: storedFigure(firstFiniteVal(row.risers, mist.risers)),
    refills: storedFigure(firstFiniteVal(refill.refillsPerYear, row.refillsPerYear, mist.refillsPerYear)),
  };
}

function mistingRowMatchesInput(row, rawInputOpt) {
  if (!row || !rawInputOpt) return false;
  if (rawInputOpt !== true && typeof rawInputOpt !== 'object') return false;
  const stored = storedMistingLayout(row);
  if (stored.nozzles === null) return false;
  const inputOpt = rawInputOpt === true ? {} : rawInputOpt;
  const M = require('./pricing-engine/constants').MOSQUITO_MISTING;
  const nextTier = lowerToken(inputOpt.tier || M.defaultTier);
  const nextSol = lowerToken(inputOpt.solution || M.defaultSolution);
  const defaultNozzles = M.tiers[nextTier]?.includedNozzles ?? stored.nozzles;
  const nextNozzles = inputOpt.nozzles == null ? defaultNozzles : positiveOrNull(inputOpt.nozzles);
  const nextRisers = inputOpt.risers == null ? 0 : storedFigure(inputOpt.risers);
  const nextRefills = inputOpt.refillsPerYear == null ? M.defaultRefillsPerYear : storedFigure(inputOpt.refillsPerYear);
  return [
    matchesOptionalToken(stored.tier, nextTier),
    matchesOptionalToken(stored.sol, nextSol),
    nextNozzles === stored.nozzles,
    matchesOptionalNumber(stored.risers, nextRisers),
    matchesOptionalNumber(stored.refills, nextRefills),
  ].every(Boolean);
}

function normBoraCareV2Token(raw, fallback) {
  const s = String(raw ?? '').trim().toLowerCase();
  return s || fallback;
}

function rawBoraCareV2Option(primary, opts, extra, keys) {
  for (const src of [opts, extra, primary]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = src[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        return String(v).trim().toLowerCase();
      }
    }
  }
  return null;
}

function boraCareV2OptionsFrom(primary, opts, extra = {}) {
  return {
    treatmentType: rawBoraCareV2Option(primary, opts, extra, ['treatmentType', 'boracareTreatmentType', 'boraCareTreatmentType']),
    atticHeight: rawBoraCareV2Option(primary, opts, extra, ['atticHeight', 'boracareAtticHeight', 'boraCareAtticHeight']),
    atticDifficulty: rawBoraCareV2Option(primary, opts, extra, ['atticDifficulty', 'boracareAtticDifficulty', 'boraCareAtticDifficulty']),
  };
}

function boraCareScopeMatchesInput(row, v1Input, boraCareInput, storedEstimateData) {
  const prior = boraCareStoredScope(row, storedEstimateData);
  if (prior.pinnedAtticSqFt === undefined && prior.pinnedSurfaceSqFt === undefined) return false;
  const next = boraCareScopeFromInputs(v1Input, plainRecord(boraCareInput));
  if (prior.pinnedAtticSqFt !== next.pinnedAtticSqFt || prior.pinnedSurfaceSqFt !== next.pinnedSurfaceSqFt) {
    return false;
  }
  const k = row.pricingKnobs && typeof row.pricingKnobs === 'object' ? row.pricingKnobs : null;
  const nextV2 = boraCareV2OptionsFrom(v1Input, plainRecord(boraCareInput));
  const priorTreatment = normBoraCareV2Token(row.treatmentType ?? k?.treatmentType, 'curative');
  const priorHeight = normBoraCareV2Token(row.atticHeight ?? k?.atticHeight, 'standard');
  const priorDiff = normBoraCareV2Token(row.atticDifficulty ?? k?.atticDifficulty, 'standard');
  // Only treat a V2 option as changed when the revision request explicitly
  // supplies it; when the gate is off, the UI omits V2 fields on reopen and
  // an unrelated revision must preserve the stored V2 quote verbatim.
  if (nextV2.treatmentType !== null && priorTreatment !== nextV2.treatmentType) return false;
  if (nextV2.atticHeight !== null && priorHeight !== nextV2.atticHeight) return false;
  if (nextV2.atticDifficulty !== null && priorDiff !== nextV2.atticDifficulty) return false;
  return true;
}

function storedRowTrustedForRevisionReuse(storedRow) {
  if (!storedRow || typeof storedRow !== 'object') return true;
  if (storedRow.sent_at || ['sent', 'viewed', 'accepted'].includes(String(storedRow.status || '').toLowerCase())) {
    return true;
  }
  return String(storedRow.pricing_authority || '').toUpperCase() === 'SERVER';
}

function firstDefinedProp(obj, keys, fallback) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return fallback;
}

function preSlabSignature(raw, isRow, property) {
  const {
    resolvePreSlabSqFt,
    normalizePreSlabTermiticideProduct,
    normalizePreSlabVolumeDiscount,
    normalizePreSlabWarranty,
    normalizePreSlabJobContext,
  } = require('./pricing-engine/service-pricing');
  const sqFt = isRow ? Number(raw.footers ? raw.footers.gallons * 10 : raw.slabSqFt) : resolvePreSlabSqFt(property, raw).value;
  const prod = normalizePreSlabTermiticideProduct(
    isRow ? (raw.productKey || 'termidor_sc') : firstDefinedProp(raw, ['productKey', 'preslabProductKey']),
    isRow ? { legacyPayload: true } : { allowIngredientAliases: true },
  ).productKey;
  const warrInput = (raw.includeWarrantyExtended || raw.warrantyExtended || (isRow && raw.warrantyExtendedSelected))
    ? 'extended'
    : firstDefinedProp(raw, ['warranty', 'warrantyTier', 'preslabWarranty'], 'basic');
  const warranty = normalizePreSlabWarranty(warrInput).warrantyTier;
  const volume = normalizePreSlabVolumeDiscount(firstDefinedProp(raw, ['volumeDiscount', 'preslabVolume'], 'none')).volumeDiscount;
  const jobContext = normalizePreSlabJobContext(firstDefinedProp(raw, ['jobContext', 'preSlabJobContext']), volume).jobContext;
  return { sqFt, prod, warranty, volume, jobContext };
}

function preSlabRowMatchesInput(row, v1Input, preSlabInput) {
  const inputObj = typeof preSlabInput === 'object' && preSlabInput !== null ? preSlabInput : {};
  const prop = {
    ...v1Input,
    ...(v1Input.property && typeof v1Input.property === 'object' ? v1Input.property : {}),
  };
  const next = preSlabSignature(inputObj, false, prop);
  const prior = preSlabSignature(row, true);
  return Number.isFinite(prior.sqFt) &&
    next.sqFt === prior.sqFt &&
    next.prod === prior.prod &&
    next.warranty === prior.warranty &&
    next.volume === prior.volume &&
    next.jobContext === prior.jobContext;
}

function applyUnchangedPreSlabKnobs(v1Input, services, storedEstimateData, storedPreSlabTermiticideRows) {
  const preSlabInput = firstDefinedProp(services, ['preSlabTermiticide', 'pre_slab_termiticide', 'preSlab', 'preSlabTermidor', 'pre_slab_termidor']);
  if (!preSlabInput || typeof v1Input.preSlabLargeRulesReplay === 'boolean') return;
  const psLarge = preSlabLargeRulesSignalForReplay(storedEstimateData);
  if (typeof psLarge !== 'boolean') return;
  if (!storedPreSlabTermiticideRows(storedEstimateData).some((row) => preSlabRowMatchesInput(row, v1Input, preSlabInput))) return;
  v1Input.preSlabLargeRulesReplay = psLarge;
  if (!v1Input.preSlabTermiticidePricingKnobs) {
    const psKnobs = preSlabTermiticideKnobSignalForReplay(storedEstimateData);
    if (psKnobs) v1Input.preSlabTermiticidePricingKnobs = psKnobs;
  }
}

function submittedFoamPoints(svcInput) {
  if (!svcInput || typeof svcInput !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(svcInput, 'points') || svcInput.points === undefined) return 5;
  if (svcInput.points === null || String(svcInput.points).trim() === '') return null;
  const pts = Number(svcInput.points);
  return Number.isInteger(pts) && pts >= 1 && pts <= 20 ? pts : null;
}

function normalizedFoamCadence(raw) {
  const token = String(raw || '').trim().toLowerCase();
  if (token === 'bimonthly' || token === 'bi_monthly' || token === 'bi-monthly' || token === 'bimonth') return 'bimonthly';
  if (token === 'monthly') return 'monthly';
  return 'quarterly';
}

function applyUnchangedFoamRevisionKnobs(v1Input, services, storedEstimateData) {
  const { storedFoamDrillRows, storedFoamRecurringRows } = require('./estimate-result-container');
  const fmPts = submittedFoamPoints(services.foam);
  const fmRows = fmPts ? storedFoamDrillRows(storedEstimateData) : [];
  const fmFallbackPts = Number(storedEstimateData?.engineRequest?.options?.foamPoints)
    || Number(storedEstimateData?.inputs?.foamPoints)
    || null;
  const fmMatch = fmRows.some((r) => (Number(r.points) || fmFallbackPts) === fmPts);
  v1Input.foamPricingKnobs = fmMatch ? foamKnobSignalForReplay(storedEstimateData) : undefined;

  const foamRecInput = firstDefinedProp(services, ['foamRecurring', 'foam_recurring']);
  const frPts = submittedFoamPoints(foamRecInput);
  const frCad = foamRecInput ? normalizedFoamCadence(foamRecInput.cadence || foamRecInput.frequency) : null;
  const frRows = frPts ? storedFoamRecurringRows(storedEstimateData) : [];
  const frFallbackPts = Number(storedEstimateData?.engineRequest?.options?.foamRecurringPoints) || null;
  const frMatch = frRows.some((r) => validFoamStamp(r.pricingKnobs)
    && (Number(r.points) || frFallbackPts) === frPts
    && normalizedFoamCadence(r.cadence || r.pricingKnobs?.cadence) === frCad);
  v1Input.foamRecurringPricingKnobs = frMatch ? foamRecurringKnobSignalForReplay(storedEstimateData) : undefined;
}

function applyUnchangedTrenchingRevisionKnobs(v1Input, services, storedEstimateData) {
  if (!services.trenching) return;
  if (!v1Input.trenchingTermiticidePricingKnobs) {
    const trKnobs = trenchingKnobSignalForReplay(storedEstimateData);
    if (trKnobs) v1Input.trenchingTermiticidePricingKnobs = trKnobs;
  }
  if (!v1Input.trenchingRenewalReplay) {
    const trRenewal = trenchingRenewalSignalForReplay(storedEstimateData);
    if (trRenewal) v1Input.trenchingRenewalReplay = trRenewal;
  }
}

function applyUnchangedPluggingRevisionKnobs(v1Input, services, storedEstimateData) {
  if (!services.plugging || typeof v1Input.pluggingV2Replay === 'boolean') return;
  const { storedPluggingRows } = require('./estimate-result-container');
  const rows = storedPluggingRows(storedEstimateData);
  if (!rows.length) return;
  const reqArea = Number(services.plugging.area);
  const reqSpacing = Number(services.plugging.spacing) || 12;
  const fallbackArea = Number(
    storedEstimateData?.engineInputs?.services?.plugging?.area
    ?? storedEstimateData?.engineRequest?.options?.plugArea
    ?? storedEstimateData?.inputs?.plugArea,
  );
  const matched = rows.some((row) => {
    const savedSpacing = Number(row.plugSpacing ?? parseFloat(row.spacing)) || 12;
    if (savedSpacing !== reqSpacing) return false;
    const rowArea = Number(row.lawnSqFt ?? row.plugArea);
    const savedArea = Number.isFinite(rowArea) && rowArea > 0 ? rowArea : fallbackArea;
    if (!(Number.isFinite(savedArea) && savedArea > 0 && Number.isFinite(reqArea) && reqArea > 0)) return false;
    return savedArea === reqArea;
  });
  if (matched) Object.assign(v1Input, pluggingReplayOverrides(storedEstimateData));
}

const PALM_ERA_REPLAY_KEYS = [
  'palmAnnualRounding',
  'palmPricingV2Replay',
];
const PALM_TREATMENT_REPLAY_KEYS = [
  'palmMinPerVisitReplay',
  'palmAppsPerYearReplay',
  'palmLegacyComboReplay',
  'palmLegacyComboPricePerPalmReplay',
  'palmLegacyNutritionReplay',
  'palmLabTestFeeReplay',
  'palmLabTestModeReplay',
  'palmLabTestPalmCountReplay',
];
const PALM_REVISION_REPLAY_KEYS = [...PALM_ERA_REPLAY_KEYS, ...PALM_TREATMENT_REPLAY_KEYS];

function clearPalmRevisionReplaySignals(v1Input) {
  for (const key of PALM_REVISION_REPLAY_KEYS) delete v1Input[key];
}

function savedPalmTreatmentFromInputs(saved) {
  const reqOpts = saved.engineRequest ? saved.engineRequest.options : null;
  if (reqOpts && reqOpts.palmInjection && reqOpts.palmInjection.treatmentType) {
    return reqOpts.palmInjection.treatmentType;
  }
  const inp = saved.engineInputs || saved.inputs || {};
  const svcPalm = inp.services ? (inp.services.palm || inp.services.palmInjection) : null;
  return (svcPalm && svcPalm.treatmentType) || inp.palmTreatmentType || null;
}

function savedPalmTreatmentType(storedEstimateData) {
  const saved = storedEstimateData || {};
  const result = saved.result || saved;
  const engineItems = saved.engineResult ? saved.engineResult.lineItems : null;
  const rows = [result.lineItems, engineItems].filter(Array.isArray).flat();
  const palmRow = (result.results ? result.results.injection : null)
    || rows.find((l) => l && l.service === 'palm_injection');
  if (palmRow && palmRow.treatmentType) return palmRow.treatmentType;
  return savedPalmTreatmentFromInputs(saved);
}

function applySavedPalmRevisionSignals(v1Input, services, storedEstimateData) {
  const palmInput = firstDefinedProp(services, ['palm', 'palmInjection']);
  if (!palmInput) return;
  const signals = require('./estimate-floor-signal-replay').savedPalmReplaySignals(storedEstimateData);
  const savedType = savedPalmTreatmentType(storedEstimateData);
  const submittedType = typeof palmInput === 'object' ? palmInput.treatmentType : null;
  const keys = savedType && submittedType && savedType === submittedType
    ? PALM_REVISION_REPLAY_KEYS
    : PALM_ERA_REPLAY_KEYS;
  for (const key of keys) {
    if (signals[key] !== undefined) v1Input[key] = signals[key];
  }
}

function storedPestFootprintForRevision(storedEstimateData, storedInputs, resolvePestFootprint) {
  const storedProp = { ...storedInputs, ...(storedInputs.property || {}) };
  const resolved = resolvePestFootprint(storedProp);
  if (!resolved.wasDefaulted && Number(resolved.footprint) > 0) return resolved.footprint;
  const storedRow = storedResultOf(storedEstimateData).results?.pest
    || storedLineItemsOf(storedEstimateData).find((r) => r?.service === 'pest_control' || r?.service === 'one_time_pest');
  const rowFp = Number(storedRow?.footprintUsed);
  return Number.isFinite(rowFp) && rowFp > 0 ? rowFp : null;
}

const APPS_TO_PEST_FREQ = Object.freeze({ 12: 'monthly', 6: 'bimonthly', 4: 'quarterly' });

function storedPestFrequencyForRevision(storedInputs, storedEstimateData, storedPest) {
  const opts = storedEstimateData?.engineRequest?.options || {};
  const rawLine = storedLineItemsOf(storedEstimateData).find((r) => r?.service === 'pest_control');
  const candidates = [
    storedInputs.services?.pest?.frequency,
    opts.pestTier,
    opts.pestFrequency,
    storedPest?.frequency,
    rawLine?.frequency,
    storedPest?.label,
  ];
  const direct = candidates.find(Boolean);
  return direct || APPS_TO_PEST_FREQ[Number(storedPest?.apps)] || null;
}

function pestLineUnchanged(pestInput, storedInputs, storedEstimateData, normalizePestFrequency) {
  if (!pestInput) return false;
  const storedPest = storedResultOf(storedEstimateData).results?.pest;
  if (!storedInputs.services?.pest && !storedPest && !storedLineItemsOf(storedEstimateData).some((r) => r?.service === 'pest_control')) return false;
  const priorFreq = storedPestFrequencyForRevision(storedInputs, storedEstimateData, storedPest);
  if (!priorFreq) return false;
  return normalizePestFrequency(priorFreq).frequency === normalizePestFrequency(pestInput.frequency).frequency;
}

function normalizedOneTimePestOptions(raw = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const rawUrg = String(obj.urgency || 'NONE').trim().toUpperCase();
  return {
    urgency: rawUrg === 'ROUTINE' ? 'NONE' : rawUrg,
    afterHours: Boolean(obj.afterHours),
    roachType: String(obj.roachType || 'none').trim().toLowerCase(),
  };
}

function oneTimePestLineUnchanged(oneTimeInput, storedInputs, storedEstimateData, replay) {
  if (!oneTimeInput) return false;
  const hadOneTime = Boolean(storedInputs.services?.oneTimePest)
    || replay.storedRequestsOneTimePest(storedEstimateData)
    || replay.storedPestServices(storedEstimateData).has('one_time_pest')
    || storedLineItemsOf(storedEstimateData).some((r) => r?.service === 'one_time_pest');
  if (!hadOneTime) return false;
  const reqOpts = storedEstimateData?.engineRequest?.options;
  const priorRaw = storedInputs.services?.oneTimePest
    || (reqOpts && typeof reqOpts === 'object'
      ? { urgency: reqOpts.urgency, afterHours: reqOpts.afterHours }
      : null)
    || storedLineItemsOf(storedEstimateData).find((r) => r?.service === 'one_time_pest')
    || {};
  const prior = normalizedOneTimePestOptions(priorRaw);
  const next = normalizedOneTimePestOptions(oneTimeInput);
  return prior.urgency === next.urgency
    && prior.afterHours === next.afterHours
    && prior.roachType === next.roachType;
}

function storedPestInputsForRevision(storedEstimateData, rawEngineInputs) {
  const candidates = [
    rawEngineInputs(storedEstimateData),
    storedEstimateData?.engineInput,
    storedEstimateData?.engineRequest?.inputs,
  ];
  return candidates.find((c) => c && typeof c === 'object') || {};
}

function applyUnchangedPestGateKnobs(v1Input, services, storedEstimateData) {
  if (!services || typeof services !== 'object') return;
  const { resolvePestFootprint, normalizePestFrequency } = require('./pricing-engine/service-pricing');
  const replay = require('./estimate-floor-signal-replay');
  const storedInputs = storedPestInputsForRevision(storedEstimateData, replay.rawEngineInputs);
  const priorFootprint = storedPestFootprintForRevision(storedEstimateData, storedInputs, resolvePestFootprint);
  const nextProp = { ...v1Input, ...(v1Input.property || {}) };
  if (priorFootprint == null || resolvePestFootprint(nextProp).footprint !== priorFootprint) return;

  const pestUnchanged = pestLineUnchanged(firstDefinedProp(services, ['pest']), storedInputs, storedEstimateData, normalizePestFrequency);
  const oneTimeUnchanged = oneTimePestLineUnchanged(firstDefinedProp(services, ['oneTimePest', 'one_time_pest']), storedInputs, storedEstimateData, replay);
  const priorPlanLarge = replay.pestPlanLargeHomeBracketsSignal(storedEstimateData);
  const priorOneTimeLarge = replay.oneTimePestLargeHomeBracketsSignal(storedEstimateData);
  if (pestUnchanged && typeof priorPlanLarge === 'boolean' && typeof v1Input.pestPlanLargeHomeBracketsReplay !== 'boolean') {
    v1Input.pestPlanLargeHomeBracketsReplay = priorPlanLarge;
  }
  if (oneTimeUnchanged && typeof priorOneTimeLarge === 'boolean' && typeof v1Input.oneTimePestLargeHomeBracketsReplay !== 'boolean') {
    v1Input.oneTimePestLargeHomeBracketsReplay = priorOneTimeLarge;
  }
  const priorPerk = replay.oneTimePestMemberPerkUnclampSignal(storedEstimateData);
  if (oneTimeUnchanged && typeof priorPerk === 'boolean' && typeof v1Input.oneTimePestMemberPerkUnclampedReplay !== 'boolean') {
    v1Input.oneTimePestMemberPerkUnclampedReplay = priorPerk;
  }
}

// Mosquito, spot sealing, bed bug work or a one-time visit kept on a revised quote stays on the prices it was quoted from (owner 2026-12-25: new prices are for new
// quotes); one added to a quote without it takes today's.
function applySavedPriceLists(v1Input, services, storedEstimateData) {
  delete v1Input.legacyMosquitoPlanPrices;
  delete v1Input.legacySealSpotPrice;
  delete v1Input.legacyBirdBoxPrices;
  delete v1Input.legacyBedBugPrices1228;
  for (const stamp of require('./pricing-engine/one-time-minimum').STAMPS) delete v1Input[stamp];
  Object.assign(v1Input, require('./estimate-floor-signal-replay').quotedOneTimeMinimums(storedEstimateData));
  if (services.exclusion) Object.assign(v1Input, require('./estimate-floor-signal-replay').quotedSealRule(storedEstimateData));
  if (services.bedBug) Object.assign(v1Input, require('./estimate-floor-signal-replay').quotedBedBugRule(storedEstimateData));
  if (services.mosquito) Object.assign(v1Input, require('./estimate-floor-signal-replay').quotedMosquitoRule(storedEstimateData));
}

// A technician's walk-up preview names no estimate to revise; `estimateId` is the server's own link to the one it will save over.
async function keepIntakePriceLists(v1Input, estimateId) {
  if (!estimateId) return;
  const row = await require('../models/db')('estimates').where({ id: estimateId }).first('status', 'sent_at', 'pricing_authority', 'estimate_data');
  if (!row || !storedRowTrustedForRevisionReuse(row)) return;
  applySavedPriceLists(v1Input, v1Input.services || {}, row.estimate_data);
  Object.assign(v1Input, require('./estimate-german-roach-replay').germanRoachReplayOverrides(row.estimate_data));
}

// Staff revisions reprice changed services on live config, but MUST preserve
// unchanged Bora-Care, mosquito misting, termite trenching, and saved palm rules
// from the trusted stored estimate on both revision preview and save.
function applyUnchangedRevisionPricingKnobs(v1Input, storedEstimateData, storedEstimateRow = null) {
  if (v1Input && typeof v1Input === 'object') {
    v1Input.foamPricingKnobs = undefined;
    v1Input.foamRecurringPricingKnobs = undefined;
    v1Input.trenchingRenewalReplay = undefined;
    v1Input.germanRoachReplay = undefined;
    v1Input.cockroachReplay = undefined;
    clearPalmRevisionReplaySignals(v1Input);
  }
  if (!v1Input || typeof v1Input !== 'object' || !storedEstimateData) return v1Input;
  if (!storedRowTrustedForRevisionReuse(storedEstimateRow)) return v1Input;
  Object.assign(v1Input, require('./estimate-german-roach-replay').germanRoachReplayOverrides(storedEstimateData));
  const services = v1Input.services || {};
  const { storedMistingRows, storedBoraCareRows, storedPreSlabTermiticideRows } = require('./estimate-result-container');
  const mistingInput = firstDefinedProp(services, ['mosquitoMisting', 'mosquito_misting']);
  if (mistingInput && !v1Input.mistingPricingKnobs) {
    const mRows = storedMistingRows(storedEstimateData).filter((r) => r.service === 'mosquito_misting');
    const mKnobs = mistingKnobSignalForReplay(storedEstimateData);
    if (mKnobs && mRows.some((row) => mistingRowMatchesInput(row, mistingInput))) {
      v1Input.mistingPricingKnobs = mKnobs;
    }
  }
  const boraCareInput = firstDefinedProp(services, ['boraCare', 'bora_care']);
  if (boraCareInput && !v1Input.boraCarePricingKnobs) {
    const bcRows = storedBoraCareRows(storedEstimateData);
    const bcKnobs = boraCareKnobSignalForReplay(storedEstimateData);
    if (bcKnobs && bcRows.some((row) => boraCareScopeMatchesInput(row, v1Input, boraCareInput, storedEstimateData))) {
      v1Input.boraCarePricingKnobs = bcKnobs;
    }
  }
  applyUnchangedTrenchingRevisionKnobs(v1Input, services, storedEstimateData);
  applyUnchangedFoamRevisionKnobs(v1Input, services, storedEstimateData);
  applyUnchangedPreSlabKnobs(v1Input, services, storedEstimateData, storedPreSlabTermiticideRows);
  applyUnchangedPluggingRevisionKnobs(v1Input, services, storedEstimateData);
  applySavedPalmRevisionSignals(v1Input, services, storedEstimateData);
  applyUnchangedPestGateKnobs(v1Input, services, storedEstimateData);
  applySavedPriceLists(v1Input, services, storedEstimateData);
  return v1Input;
}

module.exports = {
  termiteKnobSignalForReplay,
  savedBaitLine,
  mistingKnobSignalForReplay,
  preSlabTermiticideKnobSignalForReplay,
  preSlabLargeRulesSignalForReplay,
  trenchingKnobSignalForReplay,
  boraCareKnobSignalForReplay,
  foamKnobSignalForReplay,
  foamRecurringKnobSignalForReplay,
  termiticideReplayOverrides,
  pluggingReplayOverrides,
  applyUnchangedRevisionPricingKnobs,
  keepIntakePriceLists,
  storedRowTrustedForRevisionReuse,
  PRE_STAMP_TERMITE_STATION_COST,
  treeShrubKnobSignalForReplay,
  NEUTRAL_TREE_SHRUB_KNOBS,
  treeShrubPalmProvenanceForReplay,
  applyTreeShrubPalmReplay,
};
