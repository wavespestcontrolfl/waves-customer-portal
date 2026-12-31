/**
 * One-time lawn slot-profile helpers: keeps `one_time_lawn` rows split cleanly
 * between `lawn_care_one_time` and `lawn_pest_knockdown` (without touching
 * `estimate-public.js` pricing categories) and preserves commercial guards on
 * both direct rows and `show_one_time_option` synthetic primaries.
 */

const { LAWN_PEST_CONTROL, isLawnPestName, lawnTreatmentName, mentionsLawnPest } = require('../../config/one-time-lawn-names');
const { soldBedBugHeatKey } = require('../../utils/bed-bug-heat-service');

const RECURRING_ENGINE_KEYS = new Set([
  'pest_control',
  'lawn_care',
  'mosquito',
  'tree_shrub',
  'termite_bait',
  'rodent_bait',
]);

function oneTimeChoiceCatalogKey(primaryCategory) {
  return primaryCategory === 'lawn_care' ? 'lawn_care_one_time' : null;
}

function oneTimeLawnProfileFields(service, item) {
  if (service !== 'one_time_lawn') return {};
  const treatmentType = typeof item?.treatmentType === 'string' ? item.treatmentType.trim().toLowerCase() : '';
  return treatmentType ? { treatmentType } : {};
}

function isCommercialOneTimeItem(item) {
  return item?.isCommercial === true || item?.commercial === true;
}

const NON_DISPATCHABLE_ONE_TIME_SERVICES = new Set([
  'waveguard_setup',
  'manual_discount',
  'rodent_bundle_discount',
  'rodent_guarantee',
]);

function commercialOneTimeProfileFields(item, estimateIsCommercial = false) {
  return (isCommercialOneTimeItem(item) || estimateIsCommercial === true) ? { commercial: true } : {};
}

function isLawnKnockdownOneTimeItem(item = {}) {
  if (String(item.catalogServiceKey || '').trim().toLowerCase() === 'lawn_pest_knockdown') return true;
  if (String(item.treatmentType || '').trim().toLowerCase() === 'pest') return true;
  return mentionsLawnPest(item.label || item.name);
}

function isNonDispatchableFeeRow(item) {
  const svc = String(item?.service || '').toLowerCase();
  if (NON_DISPATCHABLE_ONE_TIME_SERVICES.has(svc)) return true;
  const label = String(item?.label || item?.name || '').toLowerCase();
  return /waveguard.*setup|setup\s+fee/i.test(label);
}

function isBillableOneTimeRow(item) {
  if (!item || item.quoteRequired === true || item.kind === 'discount' || isNonDispatchableFeeRow(item)) return false;
  const amt = Number(item.amount ?? item.price ?? item.total);
  return (Number.isFinite(amt) && amt > 0) || item.kind === 'included' || item.serviceSpecificDiscountApplied === true;
}

function isBillableOneTimeLawnItem(item) {
  return isBillableOneTimeRow(item) && String(item.service || '').toLowerCase() === 'one_time_lawn';
}

function authContainerHasRecurringServices(estData) {
  const auth = require('../estimate-result-container').storedEstimateContainer(estData);
  if (!auth) return false;
  const nestedRec = auth.results && auth.results.recurring ? auth.results.recurring.services : null;
  const recs = [auth.recurring && auth.recurring.services, nestedRec].filter(Array.isArray).flat();
  if (recs.some((r) => r && (Number(r.annual ?? r.price ?? r.monthly) > 0 || r.service || r.key))) return true;
  const lines = Array.isArray(auth.lineItems) ? auth.lineItems : [];
  return lines.some((l) => l && RECURRING_ENGINE_KEYS.has(l.service) && Number(l.annual ?? l.monthly) > 0);
}

function isKnockdownOnlyOneTimeChoice(primaryCategory, breakdownItems, estData) {
  const billableLawn = (breakdownItems || []).filter(isBillableOneTimeLawnItem);
  if (!billableLawn.length || billableLawn.some((item) => !isLawnKnockdownOneTimeItem(item))) return false;
  if (primaryCategory === 'lawn_care') return true;
  const hasOtherBillable = (breakdownItems || []).some((item) => isBillableOneTimeRow(item) && !isLawnKnockdownOneTimeItem(item));
  if (primaryCategory === 'bundle') return !hasOtherBillable;
  return primaryCategory === 'pest_control' && !hasOtherBillable && !authContainerHasRecurringServices(estData);
}

function syntheticOneTimeChoiceRow(primaryCategory, breakdownItems, estData, ep) {
  if (!primaryCategory || isKnockdownOnlyOneTimeChoice(primaryCategory, breakdownItems, estData)) return null;
  const ONE_TIME_CHOICE_ENGINE_KEYS = { pest_control: 'one_time_pest', mosquito: 'one_time_mosquito' };
  const labelFor = ep.oneTimeInvoiceLabelForCategory;
  const isCommercial = (breakdownItems || []).some(isCommercialOneTimeItem)
    || (typeof ep.estimateHasCommercialScope === 'function' && ep.estimateHasCommercialScope(estData));
  return {
    service: primaryCategory,
    label: (typeof labelFor === 'function' && labelFor(primaryCategory)) || 'One-time service',
    engineKey: ONE_TIME_CHOICE_ENGINE_KEYS[primaryCategory] || null,
    catalogServiceKey: isCommercial ? null : oneTimeChoiceCatalogKey(primaryCategory),
    extraFields: isCommercial ? { commercial: true } : {},
  };
}

function isSkippedOneTimeChoiceRow(hasSyntheticChoice, primaryCategory, category, service, item) {
  if (!hasSyntheticChoice || !primaryCategory || category !== primaryCategory) return false;
  if (service !== primaryCategory && !service.startsWith('one_time_')) return false;
  return !(primaryCategory === 'lawn_care' && service === 'one_time_lawn' && isLawnKnockdownOneTimeItem(item));
}

function oneTimeRowDisplayLabel(service, item, category, labelForCategory) {
  let label = String(item.label || item.name || '').trim();
  if (!label || label.toLowerCase() === service) {
    label = (category && labelForCategory(category)) || label;
  }
  if (service === 'one_time_lawn' && isLawnKnockdownOneTimeItem(item) && /^one[- ]time lawn$/i.test(label)) {
    return LAWN_PEST_CONTROL;
  }
  return label;
}

function profileDedupeKey(clean, catalogServiceKey, extraFields = {}) {
  const suffix = String(catalogServiceKey || extraFields.treatmentType || '').trim().toLowerCase();
  const disambig = suffix || (extraFields._rowDisambiguator ? String(extraFields._rowDisambiguator) : '');
  return disambig ? `${clean.toLowerCase()}|${disambig}` : clean.toLowerCase();
}

const normLawnTreatment = (val) => (typeof val === 'string' ? val.trim().toLowerCase() : '') || null;

function singleOneTimeLawnInputTreatment(svcs) {
  if (!svcs || typeof svcs !== 'object') return null;
  if (svcs.oneTimeLawn && !svcs.lawnPestControl) return normLawnTreatment(svcs.oneTimeLawn.treatmentType);
  return svcs.lawnPestControl && !svcs.oneTimeLawn ? 'pest' : null;
}

function twoLineMixedLawnTreatment(svcs, lawnRows, item) {
  if (!svcs || !svcs.oneTimeLawn || !svcs.lawnPestControl || lawnRows.length !== 2) return null;
  const idx = lawnRows.indexOf(item);
  if (idx === 0) return normLawnTreatment(svcs.oneTimeLawn.treatmentType) || 'weed';
  return idx === 1 ? 'pest' : null;
}

function lawnTreatmentFromServices(svcs, lawnRows, item) {
  return lawnRows.length === 1
    ? singleOneTimeLawnInputTreatment(svcs)
    : twoLineMixedLawnTreatment(svcs, lawnRows, item);
}

function legacyOneTimeLawnTreatment(estData, result, list, item) {
  if (!estData || !Array.isArray(list)) return null;
  const lawnRows = list.filter((r) => r && r.service === 'one_time_lawn');
  if (result && result === estData.engineResult) {
    const req = estData.engineInput || estData.engineInputs || {};
    return lawnTreatmentFromServices(req.services || estData.services, lawnRows, item);
  }
  const replaySvcs = estData.engineInputs ? estData.engineInputs.services : null;
  if (lawnRows.length === 2) return twoLineMixedLawnTreatment(replaySvcs, lawnRows, item);
  if (lawnRows.length !== 1) return null;
  const inputs = estData.inputs || {};
  return normLawnTreatment(inputs.otLawnType ?? inputs.onetimeLawnType) || singleOneTimeLawnInputTreatment(replaySvcs);
}

// The engine's own names say nothing about the treatment; a name the office typed stays. `name` keeps the name the row was saved
// under: the readers that sort the row by name (its category, its terms, a one-time choice's price) decide as they did.
function soldLawnLabel(item, treatmentType) {
  const written = String(item.label || item.displayName || item.name || 'One-Time Lawn').trim();
  const engineNamed = /^one[-_ ]time[_ ]lawn$/i.test(written);
  const label = isLawnPestName(written) ? LAWN_PEST_CONTROL : engineNamed && lawnTreatmentName(treatmentType);
  return label ? { label, name: written } : {};
}

/** The booked name of a visit that is one one-time lawn treatment, or the name it was given. */
function bookedLawnName(serviceProfile, name) {
  const services = serviceProfile?.services || [];
  if (services.length !== 1 || services[0].engineKey !== 'one_time_lawn') return name;
  return lawnTreatmentName(services[0].treatmentType) || name;
}

function breakdownIdentityFields(item, service, estData, result, list) {
  const catalogServiceKey = item.catalogServiceKey || soldBedBugHeatKey(item);
  const directTreatment = service === 'one_time_lawn' && typeof item.treatmentType === 'string' && item.treatmentType.trim()
    ? item.treatmentType.trim().toLowerCase()
    : null;
  const treatmentType = directTreatment || (service === 'one_time_lawn' && !catalogServiceKey
    ? legacyOneTimeLawnTreatment(estData, result, list, item)
    : null);
  // Marks the one-price cockroach treatment, whose page copy differs from a plan's first-visit roach fee.
  const soldFlat = item.pricingModel === 'cockroach_flat' ? { pricingModel: 'cockroach_flat' } : {};
  return { catalogServiceKey, ...soldFlat, ...(treatmentType ? { treatmentType } : {}), ...(service === 'one_time_lawn' ? soldLawnLabel(item, treatmentType) : {}) };
}

function registerBreakdownDedupe(seen, baseKey, catalogKey, rows) {
  const existing = seen.get(baseKey);
  if (!existing) {
    seen.set(baseKey, { index: rows.length, keys: new Set(catalogKey ? [catalogKey] : []) });
    return false;
  }
  if (!catalogKey || existing.keys.has(catalogKey)) return true;
  if (existing.keys.size === 0) {
    if (rows[existing.index]) rows[existing.index].catalogServiceKey = catalogKey;
    existing.keys.add(catalogKey);
    return true;
  }
  existing.keys.add(catalogKey);
  return false;
}

module.exports = {
  oneTimeChoiceCatalogKey,
  oneTimeLawnProfileFields,
  commercialOneTimeProfileFields,
  isLawnKnockdownOneTimeItem,
  syntheticOneTimeChoiceRow,
  isSkippedOneTimeChoiceRow,
  oneTimeRowDisplayLabel,
  profileDedupeKey,
  breakdownIdentityFields,
  bookedLawnName,
  registerBreakdownDedupe,
};
