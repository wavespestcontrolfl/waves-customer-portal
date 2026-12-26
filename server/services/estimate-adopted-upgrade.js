'use strict';

// Helpers for upgrading an adopted/existing one-time visit in place during
// recurring estimate conversion (owner ruling 2026-12-14, `rename standard`).
const logger = require('./logger');
const { GENERAL_LAWN_KEYS, lawnTreatmentName, treatmentOfLawnKey } = require('../config/one-time-lawn-names');
const RecurringAppointmentSeeder = require('./recurring-appointment-seeder');

const MOSQUITO_CADENCE_CATALOG_KEYS = {
  monthly: 'mosquito_monthly',
  [RecurringAppointmentSeeder.SEASONAL_FEB_OCT]: 'mosquito_seasonal',
};

const RODENT_BAIT_CADENCE_CATALOG_KEYS = { quarterly: 'rodent_bait_quarterly' };

const STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY = {
  one_time_pest_control: 'pest_control',
  ...Object.fromEntries(GENERAL_LAWN_KEYS.map((key) => [key, 'lawn_care'])),
  mosquito_one_time: 'mosquito',
  rodent_general_one_time: 'rodent_bait',
};

const CANONICAL_GUARD_LABEL_BY_FAMILY = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  tree_shrub: 'Tree & Shrub Care',
  mosquito: 'Mosquito Control',
  rodent_bait: 'Rodent Bait Station',
  termite_bait: 'Termite Bait Station',
  palm_injection: 'Palm Injection',
};

const STANDARD_ONETIME_LABELS_BY_FAMILY = {
  pest_control: new Set(['one-time pest control service', 'one-time pest control', 'one-time pest treatment', 'one-time pest treatment service', 'one-time general pest control', 'one-time general pest control service']),
  lawn_care: new Set(['one-time lawn care service', 'one-time lawn care', 'one-time lawn treatment', 'one-time lawn treatment service',
    ...GENERAL_LAWN_KEYS.map((key) => lawnTreatmentName(treatmentOfLawnKey(key))?.toLowerCase()).filter(Boolean)]),
  mosquito: new Set(['one-time mosquito control service', 'one-time mosquito control', 'one-time mosquito treatment', 'one-time mosquito treatment service']),
  rodent_bait: new Set(['rodent pest control', 'rodent pest control service', 'one-time rodent pest control', 'one-time rodent pest control service', 'one-time rodent control', 'one-time rodent control service']),
};

const normalizeStandardServiceLabel = (label) => String(label || '').trim().toLowerCase().replace(/\s+/g, ' ');

function buildCadenceEntries(deps) {
  return [
    ['pest_control', Object.values(deps.pestCadenceCatalogKeys)],
    ['lawn_care', Object.values(deps.lawnCadenceCatalogKeys)],
    ['tree_shrub', Object.values(deps.treeShrubCadenceCatalogKeys)],
    ['mosquito', Object.values(MOSQUITO_CADENCE_CATALOG_KEYS)],
    ['rodent_bait', Object.values(RODENT_BAIT_CADENCE_CATALOG_KEYS)],
  ];
}

function upgradeableProgramFamilyForCatalogKey(deps, serviceKey) {
  const key = String(serviceKey || '').trim();
  if (!key) return null;
  if (STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY[key]) return STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY[key];
  for (const [family, keys] of deps.cadenceEntries) {
    if (keys.includes(key)) return family;
  }
  return null;
}

function sameUpgradeableProgram(deps, reservedKey, unitCatalogKey) {
  const reservedFam = upgradeableProgramFamilyForCatalogKey(deps, reservedKey);
  if (!reservedFam) return false;
  const unitFam = upgradeableProgramFamilyForCatalogKey(deps, unitCatalogKey);
  return !!unitFam && reservedFam === unitFam;
}

function programFamiliesForDuplicateGuard(deps, rowOrUnit, catalogKey = null) {
  const key = String(catalogKey || '').trim();
  if (key) {
    const upgradeFam = upgradeableProgramFamilyForCatalogKey(deps, key);
    if (upgradeFam) return [upgradeFam];
    const comboFams = deps.comboRouteFamiliesFromCatalogKey(key);
    return comboFams.length ? comboFams : [key];
  }
  const fam = deps.seedingFamilyKey(rowOrUnit?.service || rowOrUnit || {}, rowOrUnit || {});
  return fam && fam !== 'service' ? [fam] : [];
}

function promotedUnitDuplicatesReservedOnDate(deps, {
  unit, unitDate, reservedRows = [], reservedServiceKeyById = null,
  pendingRewriteKeyByRowId = null, separateReservedPrograms = false, estimateHasOneTimePalmItem = false,
} = {}) {
  if (!unit || !unitDate || !Array.isArray(reservedRows) || !reservedRows.length) return false;
  const unitIsPalmInjection = unit.catalogServiceKey === 'palm_injection_semiannual';
  const unitFamilies = programFamiliesForDuplicateGuard(deps, unit, unit.catalogServiceKey);
  if (!unitFamilies.length) return false;
  return reservedRows.some((row) => {
    if (deps.scheduledDateOnly(row?.scheduled_date) !== unitDate) return false;
    const reservedKey = (separateReservedPrograms && pendingRewriteKeyByRowId?.get(row.id))
      || reservedServiceKeyById?.get(row.service_id)
      || String(row?.service_key_snapshot || '')
      || null;
    if (unitIsPalmInjection && estimateHasOneTimePalmItem) return reservedKey === 'palm_injection_semiannual';
    const reservedFamilies = programFamiliesForDuplicateGuard(deps, row, reservedKey);
    return reservedFamilies.some((fam) => unitFamilies.includes(fam));
  });
}

function shouldRenameStandardOneTimeVisit(deps, row, { priorCatalogKey = null, targetFamily = null } = {}) {
  if (!row || !targetFamily) return false;
  const allowedLabels = STANDARD_ONETIME_LABELS_BY_FAMILY[targetFamily];
  if (!allowedLabels || !allowedLabels.has(normalizeStandardServiceLabel(row.service_type))) return false;
  const priorKey = String(priorCatalogKey || '').trim();
  return !priorKey || upgradeableProgramFamilyForCatalogKey(deps, priorKey) === targetFamily;
}

function isCrossProgramOneTimeRelinkMismatch(row, { priorCatalogKey = null, targetFamily = null } = {}) {
  if (!targetFamily) return false;
  const priorKey = String(priorCatalogKey || '').trim();
  if (priorKey) {
    const oneTimeFam = STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY[priorKey] || null;
    return !!oneTimeFam && oneTimeFam !== targetFamily;
  }
  const normalized = normalizeStandardServiceLabel(row?.service_type);
  if (!normalized) return false;
  return Object.entries(STANDARD_ONETIME_LABELS_BY_FAMILY).some(
    ([fam, labels]) => fam !== targetFamily && labels.has(normalized),
  );
}

function resolveReservedCatalogKeyForFamily(deps, reservedFam, reservedSeedingPattern, seedSvc, reservedStart) {
  if (reservedFam === 'palm_injection') {
    return (reservedSeedingPattern === 'semiannual' && deps.isPalmInjectionFamily(seedSvc || {}, reservedStart))
      ? 'palm_injection_semiannual' : null;
  }
  const mapByFamily = {
    lawn_care: deps.lawnCadenceCatalogKeys,
    tree_shrub: deps.treeShrubCadenceCatalogKeys,
    pest_control: deps.pestCadenceCatalogKeys,
    mosquito: MOSQUITO_CADENCE_CATALOG_KEYS,
    rodent_bait: RODENT_BAIT_CADENCE_CATALOG_KEYS,
  };
  return mapByFamily[reservedFam]?.[reservedSeedingPattern] || null;
}

async function relabelAdoptedVisitReminder(trx, visitId, serviceName) {
  try {
    const relabel = (conn) => conn('appointment_reminders')
      .where({ scheduled_service_id: visitId })
      .update({ service_type: serviceName, updated_at: new Date() });
    if (trx.isTransaction && typeof trx.transaction === 'function') await trx.transaction(relabel);
    else await relabel(trx);
  } catch (reminderErr) {
    logger.warn(`[estimate-converter] reminder relabel failed for reserved row ${visitId}: ${reminderErr.message}`);
  }
}

async function applyReservedParentRelinkPatch(trx, { reservedStart, catalogRow, needsIdentityRelink, shouldRenameStandard }) {
  const relinkPatch = {};
  if (needsIdentityRelink) {
    relinkPatch.service_id = catalogRow.id;
    if (await trx.schema.hasColumn('scheduled_services', 'service_key_snapshot')) {
      relinkPatch.service_key_snapshot = catalogRow.service_key;
    }
  }
  if (shouldRenameStandard) relinkPatch.service_type = catalogRow.name;
  await trx('scheduled_services').where({ id: reservedStart.id }).update(relinkPatch);
  if (needsIdentityRelink) {
    reservedStart.service_id = catalogRow.id;
    if ('service_key_snapshot' in relinkPatch) reservedStart.service_key_snapshot = catalogRow.service_key;
  }
  if (shouldRenameStandard) {
    reservedStart.service_type = catalogRow.name;
    await relabelAdoptedVisitReminder(trx, reservedStart.id, catalogRow.name);
  }
}

function shouldRenameRelinkedRow(deps, catalogRow, reservedStart, { priorCatalogKey, targetFamily }) {
  return !!catalogRow && !!catalogRow.name
    && reservedStart.service_type !== catalogRow.name
    && shouldRenameStandardOneTimeVisit(deps, reservedStart, { priorCatalogKey, targetFamily });
}

const isRetiredCombinedKey = (deps, key) => !!(key && deps.retiredCombinedCatalogKeys?.has(key));

function shouldSkipReservedRelink(deps, { reservedCatalogKey, reservedKeyForSeed, reservedStart, reservedFam }) {
  return !reservedCatalogKey
    || isRetiredCombinedKey(deps, reservedKeyForSeed)
    || isCrossProgramOneTimeRelinkMismatch(reservedStart, { priorCatalogKey: reservedKeyForSeed, targetFamily: reservedFam });
}

async function relinkReservedParentCatalog(deps, trx, {
  reservedStart, seedSvc, reservedSeedingPattern, reservedKeyForSeed, capacitySnapshot,
}) {
  const reservedFam = deps.seedingFamilyKey(seedSvc || {}, reservedStart);
  const reservedCatalogKey = resolveReservedCatalogKeyForFamily(deps, reservedFam, reservedSeedingPattern, seedSvc, reservedStart);
  if (shouldSkipReservedRelink(deps, { reservedCatalogKey, reservedKeyForSeed, reservedStart, reservedFam })) return;
  const protectV2Parent = reservedStart.reservation_policy_version === 2 && capacitySnapshot?.version !== 1;
  try {
    const catalogQuery = trx('services').where({ service_key: reservedCatalogKey });
    if (protectV2Parent) await deps.lockCatalogForRelink(trx);
    const catalogRow = await catalogQuery.first(
      'id', 'name', 'service_key', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'scheduling_duration_policy',
    );
    if (catalogRow && protectV2Parent) deps.assertV2CatalogAllowance(catalogRow, reservedStart.estimated_duration_minutes);
    const needsIdentityRelink = !!catalogRow && reservedStart.service_id !== catalogRow.id;
    const shouldRenameStandard = shouldRenameRelinkedRow(deps, catalogRow, reservedStart, {
      priorCatalogKey: reservedKeyForSeed, targetFamily: reservedFam,
    });
    if (needsIdentityRelink || shouldRenameStandard) {
      await applyReservedParentRelinkPatch(trx, { reservedStart, catalogRow, needsIdentityRelink, shouldRenameStandard });
    }
    deps.assertPalmCatalogPresent(catalogRow, reservedCatalogKey);
  } catch (relinkErr) {
    deps.handleReservedParentRelinkError(relinkErr, { protectV2Parent, reservedCatalogKey });
  }
}

function shouldPrePassPestLock({ key, prePassRetiredPestPair, combinedCapacity, opts }) {
  return key === 'pest_control' && (
    prePassRetiredPestPair || combinedCapacity
    || opts.separateFirstVisitServices === true || opts.singleFirstVisitBilling === true
  );
}

function resolveReservedRowIdentity(deps, { reservedStart, reservedServiceKeyById, separateReservedPrograms }) {
  const reservedKeyForSeed = reservedServiceKeyById.get(reservedStart.service_id)
    || String(reservedStart.service_key_snapshot || '') || null;
  const reservedIdentityFamily = separateReservedPrograms
    ? (deps.seedFamilyForReservedIdentity(reservedKeyForSeed) || upgradeableProgramFamilyForCatalogKey(deps, reservedKeyForSeed))
    : upgradeableProgramFamilyForCatalogKey(deps, reservedKeyForSeed);
  return { reservedKeyForSeed, reservedIdentityFamily };
}

function guardCrossProgramSeedBinding(deps, reservedGuardSvc, reservedStart, reservedKeyForSeed) {
  if (!reservedGuardSvc) return null;
  const targetFamily = deps.seedingFamilyKey(reservedGuardSvc, reservedStart);
  return isCrossProgramOneTimeRelinkMismatch(reservedStart, { priorCatalogKey: reservedKeyForSeed, targetFamily })
    ? null : reservedGuardSvc;
}

function canonicalGuardServiceTypeForReservedRow(deps, { seedSvc, reservedRow, resolvedFamily = null }) {
  const targetFamily = resolvedFamily || (seedSvc ? deps.seedingFamilyKey(seedSvc, reservedRow || {}) : null);
  const canonical = targetFamily ? CANONICAL_GUARD_LABEL_BY_FAMILY[targetFamily] : null;
  return canonical ? (deps.guardServiceTypeFor(canonical) || null) : (deps.guardServiceTypeFor(reservedRow?.service_type) || null);
}

function resolveReservedRowLockTarget(deps, { row, keyById, recurringServices, inferredFrequencyKey, acceptedPlanFrequency }) {
  const rowKey = keyById.get(row.service_id) || String(row.service_key_snapshot || '') || null;
  const resolvedFam = deps.seedFamilyForReservedIdentity(rowKey) || upgradeableProgramFamilyForCatalogKey(deps, rowKey);
  const guardLabel = canonicalGuardServiceTypeForReservedRow(deps, { seedSvc: null, reservedRow: row, resolvedFamily: resolvedFam });
  const matchedSvc = resolvedFam ? recurringServices.find((svc) => deps.seedingFamilyKey(svc, {}) === resolvedFam) : null;
  const pattern = matchedSvc ? deps.converterFollowUpSeedingPattern(matchedSvc, row, inferredFrequencyKey, acceptedPlanFrequency) : null;
  const keepRetired = isRetiredCombinedKey(deps, rowKey);
  const targetCatalogKey = (!keepRetired && resolvedFam && pattern) ? resolveReservedCatalogKeyForFamily(deps, resolvedFam, pattern, matchedSvc, row) : null;
  return { serviceType: guardLabel || row.service_type, catalogServiceKey: targetCatalogKey, knownServiceId: targetCatalogKey ? null : (row.service_id || null) };
}

async function addReservedRowsToLockPrePass(deps, {
  lockTrx, reservedRows = [], combos = [], recurringServices = [], inferredFrequencyKey, acceptedPlanFrequency, addUnit,
}) {
  if (!Array.isArray(reservedRows) || !reservedRows.length) return;
  const ids = [...new Set(reservedRows.map((row) => row?.service_id).filter(Boolean))];
  const keyById = new Map();
  if (ids.length) {
    const svcRows = await lockTrx('services').whereIn('id', ids).select('id', 'service_key');
    for (const r of svcRows) keyById.set(r.id, r.service_key);
  }
  for (const row of reservedRows) {
    const target = resolveReservedRowLockTarget(deps, { row, keyById, recurringServices, inferredFrequencyKey, acceptedPlanFrequency });
    await addUnit(target.serviceType, target.catalogServiceKey, target.knownServiceId);
  }
  for (const combo of combos) await addUnit(combo.route.name, combo.route.catalogServiceKey);
}

function assertInSeasonReservedDate(deps, row, pattern) {
  if (pattern !== RecurringAppointmentSeeder.SEASONAL_FEB_OCT) return;
  const month = Number(String(deps.scheduledDateOnly(row?.scheduled_date) || '').slice(5, 7));
  if (month < 2 || month > 10) {
    throw Object.assign(new Error('This seasonal program runs February through October — pick an in-season visit date to finish accepting.'), {
      code: 'SEASONAL_RESERVATION_OFF_SEASON', isOperational: true, status: 409, statusCode: 409,
    });
  }
}

async function seedOneSecondaryReservedRow(deps, row, ctx) {
  const { reservedKeyForSeed, reservedIdentityFamily } = resolveReservedRowIdentity(deps, {
    reservedStart: row, reservedServiceKeyById: ctx.reservedServiceKeyById, separateReservedPrograms: ctx.separateReservedPrograms,
  });
  if (!reservedIdentityFamily) return 0;
  const matchedSvc = ctx.recurringServicesForConversion.find((svc) => deps.seedingFamilyKey(svc, {}) === reservedIdentityFamily);
  const seedSvc = guardCrossProgramSeedBinding(deps, matchedSvc, row, reservedKeyForSeed);
  if (!seedSvc) return 0;
  const pattern = deps.converterFollowUpSeedingPattern(seedSvc, row, ctx.inferredFrequencyKey, ctx.acceptedPlanFrequency);
  if (!pattern) return 0;
  assertInSeasonReservedDate(deps, row, pattern);
  const outcome = await ctx.runSeedingStep(async (trx) => {
    await relinkReservedParentCatalog(deps, trx, {
      reservedStart: row, seedSvc, reservedSeedingPattern: pattern, reservedKeyForSeed, capacitySnapshot: null,
    });
    const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
      customerId: ctx.customerId,
      serviceId: row.service_id || null,
      serviceType: canonicalGuardServiceTypeForReservedRow(deps, { seedSvc, reservedRow: row, resolvedFamily: reservedIdentityFamily }),
      excludeParentId: row.id,
      serviceAddressScope: ctx.seriesAddressScope,
    });
    if (guardError) logger.warn(`[estimate-converter] duplicate-series guard failed on secondary reserved row: ${guardError.message}`);
    if (matches.length > 0) return { kept: matches[0] };
    const seedResult = await deps.seedRecurringFollowUpsForParent(trx, row, seedSvc, {
      fallbackFrequency: ctx.inferredFrequencyKey,
      acceptedPlanFrequency: ctx.acceptedPlanFrequency,
      registerReminders: ctx.registerSeededRowsInline,
      annualPrepay: ctx.billingTerm === 'prepay_annual',
      childNotes: adoptedChildNotesForEstimate(ctx.opts, row, ctx.estimateId),
    });
    return { seedResult };
  });
  if (outcome.kept || !outcome.seedResult) return 0;
  if (ctx.deferFollowUpReminderRegistration && Array.isArray(outcome.seedResult.insertedRows)) {
    ctx.deferredFollowUpReminderRows.push(...outcome.seedResult.insertedRows);
  } else if (ctx.seedsInOwnTransaction) {
    await deps.registerSeededFollowUpReminders(outcome.seedResult.insertedRows, ctx.customerId);
  }
  return outcome.seedResult.insertedCount || 0;
}

async function relinkAndSeedSecondaryReservedRows(deps, ctx) {
  const extras = Array.isArray(ctx.reservedRows) ? ctx.reservedRows.slice(1) : [];
  let addedCount = 0;
  for (const row of extras) {
    if (!row || (ctx.reservedStart && row.id === ctx.reservedStart.id)) continue;
    try {
      addedCount += await seedOneSecondaryReservedRow(deps, row, ctx);
    } catch (err) {
      if (deps.isCatalogCapacityError(err)
        || err.code === 'PALM_RECURRING_CATALOG_MISSING'
        || err.code === 'SEASONAL_RESERVATION_OFF_SEASON') {
        throw err;
      }
      logger.error(`[estimate-converter] Failed to upgrade/seed secondary reserved row ${row.id} for estimate ${ctx.estimateId}: ${err.message}`);
    }
  }
  return addedCount;
}

function adoptedChildNotesForEstimate(opts, reservedStart, estimateId) {
  const isAdopted = !!opts.adoptedExistingAppointmentId && String(reservedStart.id) === String(opts.adoptedExistingAppointmentId);
  return isAdopted ? `Auto-scheduled follow-up from estimate #${estimateId}.` : undefined;
}

function createAdoptedUpgradeHelpers(rawDeps) {
  const deps = { ...rawDeps, cadenceEntries: buildCadenceEntries(rawDeps) };
  return {
    upgradeableProgramFamilyForCatalogKey: (key) => upgradeableProgramFamilyForCatalogKey(deps, key),
    sameUpgradeableProgram: (a, b) => sameUpgradeableProgram(deps, a, b),
    promotedUnitDuplicatesReservedOnDate: (args) => promotedUnitDuplicatesReservedOnDate(deps, args),
    shouldRenameStandardOneTimeVisit: (row, opts) => shouldRenameStandardOneTimeVisit(deps, row, opts),
    isCrossProgramOneTimeRelinkMismatch,
    relinkReservedParentCatalog: (trx, args) => relinkReservedParentCatalog(deps, trx, args),
    shouldPrePassPestLock,
    resolveReservedRowIdentity: (args) => resolveReservedRowIdentity(deps, args),
    guardCrossProgramSeedBinding: (svc, start, key) => guardCrossProgramSeedBinding(deps, svc, start, key),
    canonicalGuardServiceTypeForReservedRow: (args) => canonicalGuardServiceTypeForReservedRow(deps, args),
    addReservedRowsToLockPrePass: (args) => addReservedRowsToLockPrePass(deps, args),
    relinkAndSeedSecondaryReservedRows: (ctx) => relinkAndSeedSecondaryReservedRows(deps, ctx),
    adoptedChildNotesForEstimate,
    matchesReservedOrUpgradeable: (idMatch, resKey, unitKey) => idMatch || sameUpgradeableProgram(deps, resKey, unitKey),
  };
}

module.exports = {
  MOSQUITO_CADENCE_CATALOG_KEYS,
  RODENT_BAIT_CADENCE_CATALOG_KEYS,
  STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY,
  STANDARD_ONETIME_LABELS_BY_FAMILY,
  CANONICAL_GUARD_LABEL_BY_FAMILY,
  createAdoptedUpgradeHelpers,
};
