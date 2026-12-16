'use strict';

const { serviceNameCandidates } = require('./service-completion-profiles');

const LAWN_RECURRING_CADENCE_BY_KEY = {
  lawn_care_monthly: 'monthly',
  lawn_care_6week: 'every_6_weeks',
  lawn_care_recurring: 'bimonthly',
  lawn_care_quarterly: 'quarterly',
};
const ONE_TIME_KEY_BY_FAMILY = {
  lawn: 'lawn_care_one_time',
  mosquito: 'mosquito_one_time',
};

function lawnMosquitoFamily(key) {
  if (key === 'lawn_care_one_time' || key in LAWN_RECURRING_CADENCE_BY_KEY) return 'lawn';
  if (key === 'mosquito_one_time' || key === 'mosquito_monthly') return 'mosquito';
  return null;
}

function lawnMosquitoFamilyFromText(line) {
  const text = `${line?.service || ''} ${line?.name || ''} ${line?.label || ''} ${line?.displayName || ''}`.toLowerCase();
  if (/\bmosquito\b/.test(text)) return 'mosquito';
  if (/\blawn\b/.test(text)) return 'lawn';
  return null;
}

function hasRecurringEstimateEvidence(line, opts, cadenceFromEstimateLine) {
  if (opts.isRecurring === true || opts.listKind === 'recurring') return true;
  // Pass 'one_time' fallback so visitsPerYear: 1 is treated as single-visit, not annual.
  const cadence = cadenceFromEstimateLine(line, 'one_time');
  return Boolean(cadence && cadence !== 'one_time');
}

function isOneTimeEstimateLine(line, opts, cadenceFromEstimateLine) {
  if (opts.isRecurring === false || opts.listKind === 'one_time') return true;
  return cadenceFromEstimateLine(line, null) === 'one_time';
}

function isOneTimeCatalogRow(row, family) {
  return row.billing_type === 'one_time' || row.service_key === ONE_TIME_KEY_BY_FAMILY[family];
}

function conflictsWithCatalogBilling(name, isRecurring, serviceIndex, normalizeServiceKey) {
  for (const candidate of serviceNameCandidates(String(name || '').trim())) {
    const row = serviceIndex.byName.get(normalizeServiceKey(candidate));
    const family = row ? lawnMosquitoFamily(row.service_key) : null;
    if (!family) continue;
    const rowIsOneTime = isOneTimeCatalogRow(row, family);
    if (isRecurring ? rowIsOneTime : !rowIsOneTime) return true;
  }
  return false;
}

function matchRecurringLawnCadence(line, matched, serviceIndex, opts, { cadenceFromEstimateLine, orderedLawnKeysForLine }) {
  const expectedCadence = LAWN_RECURRING_CADENCE_BY_KEY[matched.service_key];
  const explicitRecurring = opts.isRecurring === true || opts.listKind === 'recurring';
  const structuredCadence = cadenceFromEstimateLine(line, explicitRecurring ? null : 'one_time');
  if (!expectedCadence || !structuredCadence || structuredCadence === 'one_time' || structuredCadence === expectedCadence) {
    return matched;
  }
  return orderedLawnKeysForLine(line).map((k) => serviceIndex.byKey.get(k)).find(Boolean) || null;
}

function reconcileLawnMosquitoMatch(line, matched, serviceIndex, opts = {}, deps) {
  const { cadenceFromEstimateLine } = deps;
  const recurring = hasRecurringEstimateEvidence(line, opts, cadenceFromEstimateLine);
  const oneTime = isOneTimeEstimateLine(line, opts, cadenceFromEstimateLine);
  const family = matched ? lawnMosquitoFamily(matched.service_key) : (oneTime ? lawnMosquitoFamilyFromText(line) : null);
  if (!family) return matched;
  if (oneTime && recurring) return null;
  if (matched && isOneTimeCatalogRow(matched, family)) return recurring ? null : matched;
  if (!matched || oneTime) return serviceIndex.byKey.get(ONE_TIME_KEY_BY_FAMILY[family]) || null;
  return matchRecurringLawnCadence(line, matched, serviceIndex, opts, deps);
}

function fallbackCadenceFields(matched, fallbackIsRecurring, cadenceFromEstimateLine) {
  if (!fallbackIsRecurring) return { cadence: 'one_time' };
  const raw = matched?.frequency ? cadenceFromEstimateLine({ frequency: matched.frequency }, null) : null;
  if (raw === 'every_6_weeks') return { cadence: 'custom', intervalDays: 42 };
  return { cadence: raw || 'quarterly' };
}

function resolveScheduleCatalogMatch(line, name, isRecurring, serviceIndex, state, { isFallback = false } = {}, deps) {
  if (isFallback && state?.omittedConflict) return { omit: true, matched: null };
  let matched = deps.serviceCatalogMatch(line, serviceIndex, { isRecurring });
  if (!isRecurring && matched?.service_key === 'palm_injection_semiannual') {
    matched = serviceIndex.byKey.get('palm_injection') || null;
    if (!matched) {
      if (state) state.omittedConflict = true;
      return { omit: true, matched: null };
    }
  }
  if (conflictsWithCatalogBilling(name, isRecurring, serviceIndex, deps.normalizeServiceKey)) {
    if (state) state.omittedConflict = true;
    return { omit: true, matched: null };
  }
  return { omit: false, matched };
}

module.exports = {
  reconcileLawnMosquitoMatch,
  fallbackCadenceFields,
  resolveScheduleCatalogMatch,
};
