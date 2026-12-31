'use strict';

/**
 * Which home size a new home's lookup uses while the county has none on its
 * roll (owner 2026-12-30): the home's own building permit, then a real listing
 * marked to confirm, then nothing, so the office asks the customer.
 *
 * A size the county or a technician supplied is never touched. The choice is
 * made on read, for callers that opted into the permit lookup; the stored
 * record keeps what the web said.
 */
const { countyRollVacant } = require('./ai-property-lookup');

const COUNTY_GRADE = new Set(['county', 'cadastral', 'verified']);
const REAL_LISTING = new Set(['permit', 'builder', 'listing', 'aggregator']);
// Two sizes closer than this describe the same plan.
const SIZES_AGREE_WITHIN = 0.05;

const sqft = (value) => Math.round(Number(value) || 0).toLocaleString('en-US');

function sizeEvidence(record) {
  const evidence = record?._fieldEvidence?.squareFootage;
  if (Array.isArray(evidence)) return evidence.filter(Boolean);
  return evidence ? [evidence] : [];
}

/** The record's home size came from the web and nothing county-grade backs it. No evidence at all reads as county, as the estimator does. */
function homeSizeIsWebOnly(record) {
  if (!(Number(record?.squareFootage) > 0) || Number(record._parcel?.livingAreaSqft) > 0) return false;
  const items = sizeEvidence(record);
  return items.length > 0 && !items.some((item) => COUNTY_GRADE.has(item.sourceType));
}

/** A home size the permit lookup has nothing to add to. */
function homeSizeIsSettled(record) {
  return Number(record?.squareFootage) > 0 && !homeSizeIsWebOnly(record);
}

function withSizeEvidence(record, squareFootage, evidence, choice) {
  const { squareFootage: _web, ...otherFields } = record._fieldEvidence;
  return {
    ...record,
    squareFootage,
    _fieldEvidence: evidence ? { ...otherFields, squareFootage: evidence } : otherFields,
    _homeSizeChoice: choice,
  };
}

/**
 * The record with the chosen size on it, or the same record when there is
 * nothing to choose. `permit` is the usable permit estimate or null.
 */
function chooseNewHomeSize(record, permit) {
  if (!homeSizeIsWebOnly(record)) return record;
  const webSqft = Number(record.squareFootage);
  const [web] = sizeEvidence(record);
  if (permit) {
    const disagrees = Math.abs(webSqft - permit.conditionedSqft) / permit.conditionedSqft > SIZES_AGREE_WITHIN;
    return withSizeEvidence(record, permit.conditionedSqft, {
      value: permit.conditionedSqft,
      confidence: 'medium',
      sourceType: 'permit',
      sourceLabel: 'Building permit',
      winningSource: null,
      disagreement: disagrees,
      fieldVerify: true,
      evidence: [],
    }, { basis: 'permit', webSqft, disagrees });
  }
  if (!countyRollVacant(record)) return record;
  return REAL_LISTING.has(web.sourceType)
    ? { ...record, _homeSizeChoice: { basis: 'listing', webSqft } }
    : withSizeEvidence(record, null, null, { basis: 'ask', webSqft });
}

/** The permit may size this home: it has no size, or the permit already took a web size's place. */
function permitMaySizeHome(record) {
  return !record.squareFootage || record._homeSizeChoice?.basis === 'permit';
}

function newHomeSizeReason({ basis, webSqft }) {
  return basis === 'listing'
    ? `Home sq ft not on the county roll yet (new construction), and no building permit size was found. ${sqft(webSqft)} sq ft is from an online listing. Confirm the size with the customer before pricing`
    : `Home sq ft not on the county roll yet (new construction), and no building permit size or listing was found. Ask the customer for the size on their builder's floor plan. A web page says ${sqft(webSqft)} sq ft, but it is not a listing we trust`;
}

/** The verify flags with one home-size flag that says where a chosen size came from. */
function withNewHomeSizeFlag(flags, record) {
  const choice = record?._homeSizeChoice;
  if (!choice) return flags;
  const others = flags.filter((flag) => flag.field !== 'squareFootage');
  if (choice.basis !== 'permit') {
    return [...others.filter((flag) => flag.field !== 'homeSqFt'), { field: 'homeSqFt', reason: newHomeSizeReason(choice), priority: 'HIGH' }];
  }
  if (!choice.disagrees) return others;
  const webSays = `. The web says ${sqft(choice.webSqft)} sq ft, so the two disagree`;
  return others.map((flag) => (flag.field === 'homeSqFt' ? { ...flag, reason: `${flag.reason}${webSays}` } : flag));
}

/** The lookup result with the profile's choice on its record too, so every reader of either sees one size. */
function resultWithChosenHomeSize(result) {
  if (!result?.enriched?.homeSizeChoice) return result;
  const apply = (record) => chooseNewHomeSize(record, result.enriched.permitBuildingFacts);
  const propertyRecord = apply(result.propertyRecord);
  const rentcast = result.rentcast === result.propertyRecord ? propertyRecord : apply(result.rentcast);
  return { ...result, propertyRecord, ...('rentcast' in result ? { rentcast } : {}) };
}

module.exports = {
  homeSizeIsSettled,
  chooseNewHomeSize,
  permitMaySizeHome,
  withNewHomeSizeFlag,
  resultWithChosenHomeSize,
};
