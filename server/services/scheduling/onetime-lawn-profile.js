/**
 * One-time lawn slot-profile helpers: keeps `one_time_lawn` rows split cleanly
 * between `lawn_care_one_time` and `lawn_pest_knockdown` (without touching
 * `estimate-public.js` pricing categories) and preserves commercial guards on
 * both direct rows and `show_one_time_option` synthetic primaries.
 */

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

function commercialOneTimeProfileFields(item) {
  return isCommercialOneTimeItem(item) ? { commercial: true } : {};
}

function isLawnKnockdownOneTimeItem(item = {}) {
  if (String(item.catalogServiceKey || '').trim().toLowerCase() === 'lawn_pest_knockdown') return true;
  if (String(item.treatmentType || '').trim().toLowerCase() === 'pest') return true;
  return /\blawn\s+pest\s+knockdown\b/i.test(String(item.label || item.name || ''));
}

function isBillableOneTimeRow(item) {
  if (!item || item.quoteRequired === true || item.kind === 'discount') return false;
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
    return 'Lawn Pest Knockdown Service';
  }
  return label;
}

function profileDedupeKey(clean, catalogServiceKey) {
  const suffix = String(catalogServiceKey || '').trim().toLowerCase();
  return suffix ? `${clean.toLowerCase()}|${suffix}` : clean.toLowerCase();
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
};
