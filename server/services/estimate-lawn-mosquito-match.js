'use strict';

const { serviceNameCandidates } = require('./service-completion-profiles');
const { GENERAL_LAWN_KEYS, UNPICKED_KEY, lawnTreatment, lawnTreatmentKey } = require('../config/one-time-lawn-names');
const { isMistingSystemIdentity } = require('../utils/mosquito-misting-system');

const LAWN_RECURRING_CADENCE_BY_KEY = {
  lawn_care_monthly: 'monthly',
  lawn_care_6week: 'every_6_weeks',
  lawn_care_recurring: 'bimonthly',
  lawn_care_quarterly: 'quarterly',
};
const ONE_TIME_KEY_BY_FAMILY = {
  lawn: UNPICKED_KEY,
  mosquito: 'mosquito_one_time',
};

function lawnMosquitoFamily(key) {
  if (GENERAL_LAWN_KEYS.includes(key) || key in LAWN_RECURRING_CADENCE_BY_KEY) return 'lawn';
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

function catalogOwnersForCandidate(candidateKey, serviceIndex, normalizeServiceKey) {
  const rows = Array.isArray(serviceIndex?.rows) ? serviceIndex.rows : [];
  if (!rows.length) {
    const single = serviceIndex?.byName?.get(candidateKey);
    return single ? [single] : [];
  }
  return rows.filter((row) => (
    normalizeServiceKey(row.name || '') === candidateKey
    || normalizeServiceKey(row.short_name || '') === candidateKey
  ));
}

function hasExplicitNonConflictingMatch(line, matched, isRecurring) {
  const explicit = Boolean(line?.serviceKey || line?.service_key || line?.key || line?.service);
  if (!explicit || !matched) return false;
  const family = lawnMosquitoFamily(matched.service_key);
  if (!family) return true;
  const rowIsOneTime = isOneTimeCatalogRow(matched, family);
  return isRecurring ? !rowIsOneTime : rowIsOneTime;
}

function conflictsWithCatalogBilling(name, isRecurring, serviceIndex, normalizeServiceKey, matched = null, line = null) {
  if (hasExplicitNonConflictingMatch(line, matched, isRecurring)) return false;
  for (const candidate of serviceNameCandidates(String(name || '').trim())) {
    const candidateKey = normalizeServiceKey(candidate);
    if (!candidateKey) continue;
    const owners = catalogOwnersForCandidate(candidateKey, serviceIndex, normalizeServiceKey)
      .filter((row) => lawnMosquitoFamily(row.service_key));
    if (!owners.length) continue;
    const allConflict = owners.every((row) => {
      const rowIsOneTime = isOneTimeCatalogRow(row, lawnMosquitoFamily(row.service_key));
      return isRecurring ? rowIsOneTime : !rowIsOneTime;
    });
    if (allConflict) return true;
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

function resolveMistingIdentity(line, matched, serviceIndex) {
  const installLike = String(line?.service || '').toLowerCase() === 'mosquito_misting_installation'
    || /\binstall/i.test(`${line?.name || ''} ${line?.label || ''} ${line?.displayName || ''}`);
  if (installLike) return serviceIndex.byKey.get('mosquito_misting_install') || null;
  return matched && lawnMosquitoFamily(matched.service_key) === 'mosquito' ? null : matched;
}

function isMistingEstimateLine(line) {
  return [
    line?.service, line?.serviceKey, line?.service_key, line?.key,
    line?.name, line?.label, line?.displayName,
  ].some((v) => v && isMistingSystemIdentity(v));
}

/** The services-list row of a one-time lawn line's own treatment, or null: no treatment, another service, or a key staff picked. */
function soldLawnTreatmentRow(line, serviceIndex) {
  if (line?.service !== 'one_time_lawn' || line.serviceKey || line.service_key || !lawnTreatment(line.treatmentType)) return null;
  return serviceIndex.byKey.get(lawnTreatmentKey(line.treatmentType)) || null;
}

function reconcileLawnMosquitoMatch(line, matched, serviceIndex, opts = {}, deps) {
  if (isMistingEstimateLine(line)) return resolveMistingIdentity(line, matched, serviceIndex);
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
  if (conflictsWithCatalogBilling(name, isRecurring, serviceIndex, deps.normalizeServiceKey, matched, line)) {
    if (state) state.omittedConflict = true;
    return { omit: true, matched: null };
  }
  return { omit: false, matched };
}

module.exports = {
  soldLawnTreatmentRow,
  reconcileLawnMosquitoMatch,
  fallbackCadenceFields,
  resolveScheduleCatalogMatch,
};
