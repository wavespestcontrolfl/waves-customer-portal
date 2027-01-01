'use strict';

// The Brief's Price section (owner 2026-12-28): what the customer pays for this visit, what makes that up, and the price list
// for sizing rodent work on site. Customer prices only: a product cost, margin or labor cost never comes through here.
const db = require('../models/db');
const pricing = require('./pricing-engine');
const { RODENT, SPECIALTY } = require('./pricing-engine/constants');
const { priceSanitation } = require('./pricing-engine/service-pricing');
const { sealSpotRates } = require('./pricing-engine/seal-spot-price');
const { birdBoxRates } = require('./pricing-engine/bird-box-prices');
const exclusionV2 = require('./pricing-engine/exclusion-pricing-v2');
const gates = require('../config/feature-gates');
const { completionInvoiceAmount } = require('./billing-lane');
const { acceptedVisitQuote, money } = require('./completion-pricing');
const { rawEngineInputs } = require('./estimate-floor-signal-replay');

const usd = (value) => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
const span = (values) => {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return low === high ? usd(low) : `${usd(low)} to ${usd(high)}`;
};
const row = (label, price) => ({ label, price });

const TIERS = ['light', 'standard', 'heavy'];
// Visits booked while each size was its own service.
const TIER_OF = { rodent_sanitation_light: 'light', rodent_sanitation_heavy: 'heavy' };
const tierLabel = (tier) => (tier === 'heavy' ? 'Full attic or heavy nesting' : `Up to ${RODENT.sanitation[tier].includedSqFt.toLocaleString('en-US')} sq ft`);

function trappingGroup() {
  const { standardPrice, includedFollowUps: checks, additionalCheckPrice } = RODENT.trapping;
  return { title: 'Trapping', rows: [
    row(`Setup and ${checks} check${checks === 1 ? '' : 's'}`, usd(standardPrice)),
    row('Each extra check', usd(additionalCheckPrice)),
  ] };
}

// A roof spot costs more on a tile or two-story home: shown as a range, from the rule a new quote uses.
function spotRows() {
  const cfg = RODENT.exclusionV2;
  const v2 = gates.exclusionPricingV2Live();
  const tile = gates.exclusionRoofStylePricingLive()
    ? (v2 && exclusionV2.EXCLUSION_PRICING_V2_TILE_MULTIPLIER) || SPECIALTY.exclusion.roofMultipliers?.tile || cfg.tileRoofMultiplier : 1;
  const twoStory = exclusionV2.twoStoryMultiplierForExclusion({ exclusionPricingV2: v2 }, cfg);
  const ground = sealSpotRates(cfg.wireMeshPoints, 1, { wholeHome: false });
  const hardest = sealSpotRates(cfg.wireMeshPoints, tile * twoStory, { wholeHome: false });
  return [row('Ground spot', usd(ground.standard)), row('Roof spot', span([ground.roofHigh, hardest.roofHigh]))];
}

function exclusionGroup() {
  const { linearMesh, floors, barrelEaveClosure: barrel } = RODENT.exclusionV2;
  const rows = [
    ...spotRows(),
    row('Mesh, soft surface', `${usd(linearMesh.softRatePerLF)} a ft`),
    row('Mesh, hard surface', `${usd(linearMesh.hardRatePerLF)} a ft`),
    row('Roof cover', span(Object.values(birdBoxRates()))),
  ];
  if (gates.exclusionRoofStylePricingLive()) rows.push(row(`Barrel tile eaves, ${usd(barrel.minimum)} minimum`, `${usd(barrel.perFt)} a ft`));
  rows.push(row('Minimum', usd(floors.pointOnly)), row('Minimum with mesh', usd(floors.includesLinearMesh)));
  if (gates.exclusionWholeHomeLive()) {
    const table = gates.exclusionPricingV2Live() ? exclusionV2.EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS : SPECIALTY.exclusion.minimumsByHomeSqFt;
    rows.push(row('Whole home minimum', span(table.map((bracket) => bracket.minimum))));
  }
  return { title: 'Exclusion', rows };
}

// Mesh or covers sold on their own have their own prices, not the exclusion job's.
const MESH_NAMES = { wood_soft: 'Soft surface', concrete_masonry: 'Hard surface', roofline_soffit_eave: 'Roofline, soffit or eave', tile_steep_fragile_roofline: 'Tile or steep roof' };
const meshGroup = () => ({ title: 'Wire mesh', rows: Object.entries(MESH_NAMES).map(([key, name]) => {
  const { ratePerLinearFoot, minimum } = RODENT.wireMesh.substrates[key];
  return row(`${name}, ${usd(minimum)} minimum`, `${usd(ratePerLinearFoot)} a ft`);
}) });
const COVER_NAMES = { small_bird_box: 'Small', standard_bird_box: 'Standard', additional_standard_same_visit: 'Each extra standard, same visit', large_bird_box: 'Large', oversized_complex_custom: 'Oversized' };
const coverGroup = () => ({ title: 'Roof covers', rows: Object.entries(COVER_NAMES).map(([key, name]) => row(name, usd(RODENT.birdBoxes[key]))) });

function extraRows(tiers) {
  const terms = tiers.map((tier) => RODENT.sanitation[tier]);
  return [
    row('Each extra sq ft', span(terms.map((term) => term.additionalPerSqFt))),
    row('Each extra cu ft of debris', span(terms.map((term) => term.additionalDebrisPerCuFt))),
  ];
}

const sanitationGroup = () => ({ title: 'Sanitation', rows: [...TIERS.map((tier) => row(tierLabel(tier), usd(RODENT.sanitation[tier].base))), ...extraRows(TIERS)] });

// The new exclusion prices credit the inspection instead of taking a percent off a package with exclusion in it (exclusion-pricing-v2.js).
function togetherGroup() {
  const { trapSanitation, trapExclusion, fullRemediation } = RODENT.bundles;
  // The discount never takes the package below its minimum; all three has one for each sanitation size, in the Sanitation list's order.
  const off = (label, bundle, floors = [bundle.floor]) => row(`${label}, ${floors.map(usd).join(' / ')} minimum`, `${Math.round(bundle.discount * 100)}% off`);
  return { title: 'Booked together', rows: [
    off('Trapping + sanitation', trapSanitation),
    ...(gates.exclusionPricingV2Live() ? [] : [
      off('Trapping + exclusion', trapExclusion),
      off('All three', fullRemediation, TIERS.map((tier) => fullRemediation.floors[tier])),
    ]),
  ] };
}

const everyGroup = () => [trappingGroup(), exclusionGroup(), sanitationGroup(), togetherGroup()];
// The visit's own line already says this one.
const INSPECTION = 'Inspection';
const inspectionGroups = () => [{ title: INSPECTION, rows: [row('Rodent inspection', usd(RODENT.inspection.fee))] }, ...everyGroup()];
const extraSanitation = (tier) => [{ title: 'If there is more', rows: extraRows([tier]) }];
const GROUPS = {
  rodent_inspection: inspectionGroups, rodent_general_one_time: inspectionGroups,
  rodent_trapping: () => [trappingGroup()], rodent_trapping_followup: () => [trappingGroup()], rodent_trap_check_additional: () => [trappingGroup()],
  rodent_exclusion: () => [trappingGroup(), exclusionGroup()], rodent_exclusion_only: () => [exclusionGroup()],
  rodent_wire_mesh: () => [meshGroup()], rodent_bird_box: () => [coverGroup()],
  rodent_sanitation_standard: () => [sanitationGroup()],
  ...Object.fromEntries(Object.keys(TIER_OF).map((key) => [key, () => extraSanitation(TIER_OF[key])])),
  rodent_trapping_exclusion: everyGroup, rodent_trapping_sanitation: everyGroup, rodent_trapping_exclusion_sanitation: everyGroup,
};

// The live price list for a service, or [] when it has none or today's prices cannot be read (never the built-in ones instead).
async function priceListFor(serviceKey, conn = db) {
  const groups = Object.hasOwn(GROUPS, serviceKey || '') && GROUPS[serviceKey];
  if (!groups) return [];
  if (pricing.needsSync() && await pricing.syncConstantsFromDB(conn) === false) return [];
  return groups();
}

// The sizes a saved quote priced its sanitation from: the engine's own input, or the office form's.
function sanitationSizes(estimate) {
  const data = typeof estimate.estimate_data === 'string' ? JSON.parse(estimate.estimate_data) : estimate.estimate_data || {};
  const engine = rawEngineInputs(data)?.services?.sanitation;
  if (engine) return engine;
  const form = data.engineRequest?.options;
  return form?.sanitationTier ? { tier: form.sanitationTier, affectedSqFt: Number(form.sanitationArea) || 0,
    insulationRemovalCuFt: Number(form.sanitationDebris) || 0, accessType: form.sanitationAccess || 'normal' } : null;
}

// A quoted cleanup shows what more of its own size costs; one with no quote shows every size.
function groupsFor(list, serviceKey, { estimate }) {
  const tier = serviceKey === 'rodent_sanitation_standard' && estimate && sanitationSizes(estimate)?.tier;
  return list.length && TIERS.includes(tier) ? extraSanitation(tier) : list;
}

// What makes a sanitation price up. Only when today's rule still gives the exact price that was quoted.
function sanitationRows(estimate, amount) {
  const sizes = sanitationSizes(estimate);
  if (!sizes) return [];
  const priced = priceSanitation(sizes);
  if (money(priced.price) !== amount || priced.accessMult !== 1 || !(priced.sqFtOverage || priced.debrisOverage)) return [];
  const debris = priced.debrisOverage * RODENT.sanitation[priced.tier].additionalDebrisPerCuFt;
  const rounding = money(Math.abs(amount - priced.base - priced.sqFtCharge - debris));
  return [
    row(tierLabel(priced.tier), usd(priced.base)),
    priced.sqFtOverage > 0 && row(`${priced.sqFtOverage.toLocaleString('en-US')} sq ft more`, usd(priced.sqFtCharge)),
    priced.debrisOverage > 0 && row(`${priced.debrisOverage} cu ft more debris`, usd(debris)),
    rounding > 0 && row('Rounding', `${amount < priced.base + priced.sqFtCharge + debris ? '-' : ''}${usd(rounding)}`),
  ].filter(Boolean);
}

// A quote's row names in the price list's words.
const PART_NAMES = { 'Wire Mesh Points': 'Spots sealed', 'Bird Boxes': 'Roof covers', 'Linear Mesh': 'Mesh', 'Inspect & Assessment': 'Inspection', 'Inspection & Assessment': 'Inspection' };
const partName = (label) => { const part = String(label).split(' — ').pop(); return PART_NAMES[part] || part; };

function madeUpOf({ estimate, lines }, amount) {
  if (!lines.length || amount === 0) return [];
  if (lines.length > 1) {
    const parts = lines.map((line) => [partName(line.estimateLabel), money(line.acceptedOneTimePrice ?? line.price)]);
    const total = money(parts.reduce((sum, [, price]) => sum + (price ?? NaN), 0));
    return total === amount ? parts.map(([label, price]) => row(label, usd(price))) : [];
  }
  if (/sanitation/.test(lines[0].sourceLine?.service || '')) return sanitationRows(estimate, amount);
  // The Cockroach Treatment's row counts `treatments`; the retired German cleanout's, `visits`.
  const visits = lines[0].source === 'recurring' ? 0 : Number(lines[0].sourceLine?.visits ?? lines[0].sourceLine?.treatments);
  return visits > 1 ? [row('Visits included', String(visits))] : [];
}

const UNITS = { application: ' a visit', month: ' a month', one_time: '' };
const NO_QUOTE = { lines: [], amount: null, unit: 'one_time' };

const amountText = (amount, unit) => (amount === 0 ? 'No charge' : `${usd(amount)}${UNITS[unit]}`);

// What completing the visit bills for it, by the billing rule (billing-lane.js), or null when it has no price of its own. Monthly
// dues are the plan's price, not a visit's: a visit that would bill them has none.
async function bookedAmount(visit, conn) {
  const customer = await conn('customers').where({ id: visit.customer_id }).first('billing_mode', 'per_application_fee', 'monthly_rate');
  const billed = (monthlyRate) => completionInvoiceAmount({ estimatedPrice: visit.estimated_price, isCallback: visit.is_callback,
    perApplicationBilling: customer.billing_mode === 'per_application', perApplicationFee: customer.per_application_fee,
    monthlyRate, billingMode: customer.billing_mode, primaryLinePrice: visit.primary_line_price, serviceType: visit.service_type });
  const own = billed(null);
  if (own > 0) return money(own);
  const free = visit.is_callback || visit.estimated_price != null;
  return free && billed(customer.monthly_rate) === 0 ? 0 : null;
}

/**
 * { name, amount, rows, groups } for one booked visit, or null when there is no price to show. `amount` is what the visit
 * itself bills; a visit with no price of its own shows the price its accepted quote gave it.
 */
async function visitPrice(visit, conn = db) {
  const service = await conn('services').where({ id: visit.service_id || null }).first('service_key');
  const serviceKey = service ? service.service_key : visit.service_key_snapshot;
  const quote = await acceptedVisitQuote(visit, serviceKey, conn) || NO_QUOTE;
  const list = groupsFor(await priceListFor(serviceKey, conn), serviceKey, quote);
  const booked = await bookedAmount(visit, conn);
  const { amount, unit } = booked === null ? quote : { amount: booked, unit: 'one_time' };
  if (amount === null) return list.length ? { name: visit.service_type, amount: null, rows: [], groups: list } : null;
  return { name: visit.service_type, amount: amountText(amount, unit), rows: madeUpOf(quote, amount),
    groups: list.filter((group) => group.title !== INSPECTION) };
}

module.exports = { visitPrice, priceListFor };
