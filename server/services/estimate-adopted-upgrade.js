'use strict';

/**
 * Helpers for upgrading an adopted/existing one-time visit in place during
 * recurring estimate conversion (owner ruling 2026-12-14, `rename standard`).
 *
 * Keeps distinct service programs strictly separate (pest_control, lawn_care,
 * tree_shrub, mosquito, termite_bait, rodent_bait, palm_injection) so
 * multi-service bundles still promote companion programs, while preventing
 * same-program same-day duplicates and renaming standard system one-time
 * labels to the accepted recurring catalog row's name.
 */
const logger = require('./logger');
const RecurringAppointmentSeeder = require('./recurring-appointment-seeder');

const MOSQUITO_CADENCE_CATALOG_KEYS = {
  monthly: 'mosquito_monthly',
  [RecurringAppointmentSeeder.SEASONAL_FEB_OCT]: 'mosquito_seasonal',
};

const RODENT_BAIT_CADENCE_CATALOG_KEYS = {
  quarterly: 'rodent_bait_quarterly',
};

const STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY = {
  one_time_pest_control: 'pest_control',
  lawn_care_one_time: 'lawn_care',
  mosquito_one_time: 'mosquito',
  rodent_general_one_time: 'rodent_bait',
};

const STANDARD_ONETIME_LABELS_BY_FAMILY = {
  pest_control: new Set([
    'one-time pest control service',
    'one-time pest control',
    'one-time pest treatment',
    'one-time pest treatment service',
    'one-time general pest control',
    'one-time general pest control service',
  ]),
  lawn_care: new Set([
    'one-time lawn care service',
    'one-time lawn care',
    'one-time lawn treatment',
    'one-time lawn treatment service',
  ]),
  mosquito: new Set([
    'one-time mosquito control service',
    'one-time mosquito control',
    'one-time mosquito treatment',
    'one-time mosquito treatment service',
  ]),
  rodent_bait: new Set([
    'rodent pest control',
    'rodent pest control service',
    'one-time rodent pest control',
    'one-time rodent pest control service',
    'one-time rodent control',
    'one-time rodent control service',
  ]),
};

function normalizeStandardServiceLabel(label) {
  return String(label || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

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
    if (comboFams.length) return comboFams;
    return [key];
  }
  const fam = deps.seedingFamilyKey(rowOrUnit?.service || rowOrUnit || {}, rowOrUnit || {});
  return fam && fam !== 'service' ? [fam] : [];
}

function promotedUnitDuplicatesReservedOnDate(deps, {
  unit,
  unitDate,
  reservedRows = [],
  reservedServiceKeyById = null,
  pendingRewriteKeyByRowId = null,
  separateReservedPrograms = false,
  estimateHasOneTimePalmItem = false,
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
    if (unitIsPalmInjection && estimateHasOneTimePalmItem) {
      return reservedKey === 'palm_injection_semiannual';
    }
    const reservedFamilies = programFamiliesForDuplicateGuard(deps, row, reservedKey);
    return reservedFamilies.some((fam) => unitFamilies.includes(fam));
  });
}

function shouldRenameStandardOneTimeVisit(deps, row, { priorCatalogKey = null, targetFamily = null } = {}) {
  if (!row || !targetFamily) return false;
  const allowedLabels = STANDARD_ONETIME_LABELS_BY_FAMILY[targetFamily];
  if (!allowedLabels) return false;
  const normalized = normalizeStandardServiceLabel(row.service_type);
  if (!allowedLabels.has(normalized)) return false;
  const priorKey = String(priorCatalogKey || '').trim();
  if (priorKey && upgradeableProgramFamilyForCatalogKey(deps, priorKey) !== targetFamily) return false;
  return true;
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
      ? 'palm_injection_semiannual'
      : null;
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
    if (trx.isTransaction && typeof trx.transaction === 'function') {
      await trx.transaction(relabel);
    } else {
      await relabel(trx);
    }
  } catch (reminderErr) {
    logger.warn(`[estimate-converter] reminder relabel failed for reserved row ${visitId}: ${reminderErr.message}`);
  }
}

async function applyReservedParentRelinkPatch(trx, {
  reservedStart,
  catalogRow,
  needsIdentityRelink,
  shouldRenameStandard,
}) {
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

async function relinkReservedParentCatalog(deps, trx, {
  reservedStart,
  seedSvc,
  reservedSeedingPattern,
  reservedKeyForSeed,
  capacitySnapshot,
}) {
  const reservedFam = deps.seedingFamilyKey(seedSvc || {}, reservedStart);
  const reservedCatalogKey = resolveReservedCatalogKeyForFamily(
    deps, reservedFam, reservedSeedingPattern, seedSvc, reservedStart,
  );
  if (!reservedCatalogKey || isCrossProgramOneTimeRelinkMismatch(reservedStart, {
    priorCatalogKey: reservedKeyForSeed,
    targetFamily: reservedFam,
  })) {
    return;
  }
  const protectV2Parent = reservedStart.reservation_policy_version === 2
    && capacitySnapshot?.version !== 1;
  try {
    const catalogQuery = trx('services').where({ service_key: reservedCatalogKey });
    if (protectV2Parent) await deps.lockCatalogForRelink(trx);
    const catalogRow = await catalogQuery.first('id', 'name', 'service_key', 'default_duration_minutes', 'min_duration_minutes',
      'max_duration_minutes', 'scheduling_duration_policy');
    if (catalogRow && protectV2Parent) {
      deps.assertV2CatalogAllowance(catalogRow, reservedStart.estimated_duration_minutes);
    }
    const needsIdentityRelink = !!catalogRow && reservedStart.service_id !== catalogRow.id;
    const shouldRenameStandard = shouldRenameRelinkedRow(deps, catalogRow, reservedStart, {
      priorCatalogKey: reservedKeyForSeed,
      targetFamily: reservedFam,
    });
    if (needsIdentityRelink || shouldRenameStandard) {
      await applyReservedParentRelinkPatch(trx, {
        reservedStart, catalogRow, needsIdentityRelink, shouldRenameStandard,
      });
    }
    deps.assertPalmCatalogPresent(catalogRow, reservedCatalogKey);
  } catch (relinkErr) {
    deps.handleReservedParentRelinkError(relinkErr, { protectV2Parent, reservedCatalogKey });
  }
}

function shouldPrePassPestLock({ key, prePassRetiredPestPair, combinedCapacity, opts }) {
  return key === 'pest_control' && (
    prePassRetiredPestPair
    || combinedCapacity
    || opts.separateFirstVisitServices === true
    || opts.singleFirstVisitBilling === true
  );
}

function resolveReservedRowIdentity(deps, {
  reservedStart,
  reservedServiceKeyById,
  separateReservedPrograms,
}) {
  const reservedKeyForSeed = reservedServiceKeyById.get(reservedStart.service_id)
    || String(reservedStart.service_key_snapshot || '') || null;
  const reservedIdentityFamily = separateReservedPrograms
    ? (deps.seedFamilyForReservedIdentity(reservedKeyForSeed)
      || upgradeableProgramFamilyForCatalogKey(deps, reservedKeyForSeed))
    : upgradeableProgramFamilyForCatalogKey(deps, reservedKeyForSeed);
  return { reservedKeyForSeed, reservedIdentityFamily };
}

function guardCrossProgramSeedBinding(deps, reservedGuardSvc, reservedStart, reservedKeyForSeed) {
  if (!reservedGuardSvc) return null;
  if (isCrossProgramOneTimeRelinkMismatch(reservedStart, {
    priorCatalogKey: reservedKeyForSeed,
    targetFamily: deps.seedingFamilyKey(reservedGuardSvc, reservedStart),
  })) {
    return null;
  }
  return reservedGuardSvc;
}

function adoptedChildNotesForEstimate(opts, reservedStart, estimateId) {
  const isAdopted = !!opts.adoptedExistingAppointmentId
    && String(reservedStart.id) === String(opts.adoptedExistingAppointmentId);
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
    adoptedChildNotesForEstimate,
    matchesReservedOrUpgradeable: (idMatch, resKey, unitKey) => idMatch || sameUpgradeableProgram(deps, resKey, unitKey),
  };
}

module.exports = {
  MOSQUITO_CADENCE_CATALOG_KEYS,
  RODENT_BAIT_CADENCE_CATALOG_KEYS,
  STANDARD_ONETIME_UPGRADE_FAMILY_BY_KEY,
  STANDARD_ONETIME_LABELS_BY_FAMILY,
  createAdoptedUpgradeHelpers,
};
