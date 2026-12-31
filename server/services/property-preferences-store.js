'use strict';

/**
 * Multi-home property preferences store (sparse per-property overrides for secondary homes).
 *
 * - Primary home (or single-home account): reads/writes `property_preferences` directly.
 * - Secondary active home: reads `property_preference_overrides` for that `property_id`,
 *   overlaying only explicitly saved secondary fields onto `property_preferences` (marked
 *   `inherited: true` until its first save). Never snapshots primary access codes into the
 *   secondary override row. `contact_preference` always stays customer-wide on `property_preferences`.
 */
const { JSON_FIELDS, ALLOWED_FIELDS, normalizeUpdatesForStorage } = require('./property-preferences-schema');
const { NEW_SOD_COLUMNS } = require('./lawn-sod-holds');
const { loadPrefsForVisits } = require('./call-notes-by-house');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_COLS = new Set([
  'id', 'customer_id', 'created_at', 'updated_at',
  'contact_preference', 'irrigation_home_changed_at', 'irrigation_confirmed_fields',
]);
const ACCESS_CODE_COLS = {
  neighborhood_gate_code: 'neighborhood_gate',
  property_gate_code: 'property_gate',
  garage_code: 'garage',
  lockbox_code: 'lockbox',
};
const PRIMARY_PROMOTION_COLS = new Set([
  ...ALLOWED_FIELDS,
  ...NEW_SOD_COLUMNS,
  'chemical_sensitivities',
  'chemical_sensitivity_details',
  'irrigation_system',
]);

function hydrateJsonFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = { ...obj };
  for (const field of JSON_FIELDS) {
    if (field in out && typeof out[field] === 'string') {
      try {
        out[field] = JSON.parse(out[field]);
      } catch {
        // Leave unparseable legacy strings untouched rather than crashing reads.
      }
    }
  }
  return out;
}

function extractPropertyFieldsFromPrimary(primaryRow) {
  if (!primaryRow || typeof primaryRow !== 'object') return {};
  const copy = {};
  for (const [k, v] of Object.entries(primaryRow)) {
    if (META_COLS.has(k)) continue;
    copy[k] = v;
  }
  return hydrateJsonFields(copy);
}

// `homes` = the customer's active homes.
function pickTargetHome(homes, raw) {
  const match = homes.find((h) => h.id === raw);
  if (!match) return { error: 'Property not found for this customer', status: 404 };
  const isSecondary = homes.length > 1 && !match.is_primary;
  return { propertyId: match.id, isSecondary };
}

async function resolveTargetProperty(conn, customerId, propertyId) {
  const raw = propertyId === undefined || propertyId === null ? '' : String(propertyId).trim();
  if (!raw) return { propertyId: null, isSecondary: false };
  if (!UUID_RE.test(raw)) return { error: 'Invalid propertyId', status: 400 };
  const homes = await conn('customer_properties')
    .where({ customer_id: customerId, active: true })
    .select('id', 'is_primary');
  return pickTargetHome(homes, raw);
}

function mergeEffectiveSecondary(primaryRow, overrideRow, customerId) {
  const base = primaryRow ? hydrateJsonFields({ ...primaryRow }) : { customer_id: customerId };
  if (!overrideRow) {
    return {
      ...base,
      contact_preference: primaryRow?.contact_preference ?? null,
    };
  }
  const ov = hydrateJsonFields(overrideRow.overrides || {});
  return {
    ...base,
    ...ov,
    contact_preference: primaryRow?.contact_preference ?? null,
    updated_at: overrideRow.updated_at || base.updated_at || null,
  };
}

// What a home's preferences are, from rows already read. `overrideRow` counts only for a second home.
function effectiveFromRows(target, primary, overrideRow, customerId) {
  if (!target.isSecondary) {
    return { prefs: primary || null, inherited: false, propertyId: target.propertyId, isSecondary: false };
  }
  if (!overrideRow) {
    return { prefs: primary ? hydrateJsonFields(primary) : null, inherited: true, propertyId: target.propertyId, isSecondary: true, explicitOverrides: null };
  }
  const explicitOverrides = hydrateJsonFields(overrideRow.overrides || {});
  const merged = mergeEffectiveSecondary(primary, overrideRow, customerId);
  return { prefs: merged, inherited: false, propertyId: target.propertyId, isSecondary: true, explicitOverrides };
}

async function readEffectivePreferences(conn, customerId, propertyId = null, { lock = false } = {}) {
  const target = await resolveTargetProperty(conn, customerId, propertyId);
  if (target.error) return target;
  const primaryQuery = conn('property_preferences').where({ customer_id: customerId });
  if (lock) primaryQuery.forShare();
  const primary = await primaryQuery.first();
  if (!target.isSecondary) return effectiveFromRows(target, primary, null, customerId);
  const overrideQuery = conn('property_preference_overrides')
    .where({ property_id: target.propertyId, customer_id: customerId });
  if (lock) overrideQuery.forShare();
  return effectiveFromRows(target, primary, await overrideQuery.first('overrides', 'updated_at'), customerId);
}

function rowsByCustomer(rows) {
  const byCustomer = new Map();
  for (const row of rows) byCustomer.set(row.customer_id, [...(byCustomer.get(row.customer_id) || []), row]);
  return byCustomer;
}

/**
 * readEffectivePreferences for every visit of a day, with one read per table. Map of visit id to:
 *   effective    what readEffectivePreferences answers for the visit's home
 *   prefs        the same preferences, without a caller's note that could be about another home
 *   codeSources  with `withCodeSources` (a technician's list): every place the customer's codes are stored, to hide them in notes
 * A failed read rejects, so the caller shows nothing. Never turn it into "no codes on file": the codes would then stay in the notes.
 */
async function readDayPreferences(conn, visits, { withCodeSources = false } = {}) {
  if (!visits.length) return new Map();
  const customerIds = [...new Set(visits.map((v) => v.customer_id).filter(Boolean))];
  const readOverrides = () => conn('property_preference_overrides').whereIn('customer_id', customerIds)
    .select('customer_id', 'property_id', 'overrides', 'updated_at');
  const [homeRows, primaryRows, codeRows] = await Promise.all([
    visits.some((v) => v.property_id)
      ? conn('customer_properties').whereIn('customer_id', customerIds).where({ active: true }).select('id', 'customer_id', 'is_primary')
      : [],
    conn('property_preferences').whereIn('customer_id', customerIds).select('*'),
    withCodeSources ? readOverrides() : null,
  ]);
  const homes = rowsByCustomer(homeRows);
  const primaries = new Map(primaryRows.map((row) => [row.customer_id, row]));
  const targets = visits.map((v) => (v.property_id
    ? pickTargetHome(homes.get(v.customer_id) || [], v.property_id)
    : { propertyId: null, isSecondary: false }));
  // The office needs the overrides only when a stop is at a second home.
  const overrideRows = codeRows || (targets.some((t) => t.isSecondary) ? await readOverrides() : []);
  const overrides = rowsByCustomer(overrideRows);
  const effective = visits.map((v, i) => (targets[i].error ? targets[i] : effectiveFromRows(
    targets[i],
    primaries.has(v.customer_id) ? { ...primaries.get(v.customer_id) } : null,
    (overrides.get(v.customer_id) || []).find((row) => row.property_id === targets[i].propertyId),
    v.customer_id,
  )));
  const prefs = await loadPrefsForVisits(conn, effective.map((e) => e.prefs || null));
  return new Map(visits.map((v, i) => [v.id, {
    effective: effective[i],
    prefs: prefs[i],
    codeSources: withCodeSources ? codeSourcesFromRows(primaries.get(v.customer_id), overrides.get(v.customer_id)) : null,
  }]));
}

async function readEffectiveSecondaryForUpdate(trx, customerId, propertyId, primaryRow = null) {
  const overrideRow = await trx('property_preference_overrides')
    .where({ property_id: propertyId, customer_id: customerId })
    .forUpdate()
    .first('id', 'overrides', 'updated_at');
  return mergeEffectiveSecondary(primaryRow, overrideRow, customerId);
}

function codeSourcesFromRows(primary, overrideRows) {
  const sources = [];
  if (primary) sources.push(primary);
  for (const row of Array.isArray(overrideRows) ? overrideRows : []) {
    if (row && row.overrides && typeof row.overrides === 'object') {
      sources.push(row.overrides);
    }
  }
  return sources;
}

async function readAllCustomerAccessCodeSources(conn, customerId) {
  const [primary, overrideRows] = await Promise.all([
    conn('property_preferences')
      .where({ customer_id: customerId })
      .first('neighborhood_gate_code', 'property_gate_code', 'garage_code', 'lockbox_code'),
    conn('property_preference_overrides')
      .where({ customer_id: customerId })
      .select('overrides'),
  ]);
  return codeSourcesFromRows(primary, overrideRows);
}

async function syncSecondaryAccessCodes(trx, customerId, propertyId, updates, { previousOverrides = {}, adminUserId = null } = {}) {
  const accessCodeCapture = require('./access-code-capture');
  for (const [col, kind] of Object.entries(ACCESS_CODE_COLS)) {
    if (!(col in updates)) continue;
    const code = String(updates[col] || '').trim();
    const prevCode = String(previousOverrides?.[col] || '').trim();
    if (!code) {
      if (prevCode) {
        await accessCodeCapture.retireSecondaryProfileCode(trx, {
          customerId, propertyId, kind, code: prevCode, adminUserId,
        });
      }
      continue;
    }
    if (prevCode && prevCode.toLowerCase() === code.toLowerCase()) continue;
    const res = await accessCodeCapture.addByStaff(trx, {
      customerId, propertyId, kind, life: 'standing', code, adminUserId: adminUserId || null,
    });
    const refusal = res?.code || res?.error || res?.reason || null;
    if (!res?.ok && refusal !== 'duplicate_active') {
      const err = new Error(refusal || 'Access code rejected');
      err.status = res?.status || 400;
      err.code = 'ACCESS_CODE_REJECTED';
      err.field = col;
      throw err;
    }
    if (prevCode) {
      await accessCodeCapture.retireSecondaryProfileCode(trx, {
        customerId, propertyId, kind, code: prevCode, excludeId: res?.row?.id || null, adminUserId,
      });
    }
  }
}

async function writeSecondaryPreferences(trx, customerId, propertyId, updates, { primaryRow = null, adminUserId = null } = {}) {
  const secondaryUpdates = hydrateJsonFields({ ...updates });
  const existing = await trx('property_preference_overrides')
    .where({ property_id: propertyId, customer_id: customerId })
    .forUpdate()
    .first('id', 'overrides', 'updated_at');
  const previousEffective = mergeEffectiveSecondary(primaryRow, existing, customerId);

  if ('contact_preference' in secondaryUpdates) {
    const contactPref = secondaryUpdates.contact_preference;
    delete secondaryUpdates.contact_preference;
    if (primaryRow) {
      await trx('property_preferences')
        .where({ customer_id: customerId })
        .update({ contact_preference: contactPref, updated_at: trx.fn.now() });
    } else {
      await trx('property_preferences')
        .insert({ customer_id: customerId, contact_preference: contactPref })
        .onConflict('customer_id')
        .merge({ contact_preference: contactPref, updated_at: trx.fn.now() });
    }
  }
  if (Object.keys(secondaryUpdates).length === 0) {
    return { previous: previousEffective, next: null, skippedOverride: true };
  }
  // Sparse override: store only fields explicitly saved for this secondary home
  // so primary access codes or other primary fields are never snapshotted here.
  const base = existing ? hydrateJsonFields({ ...(existing.overrides || {}) }) : {};
  const nextOverrides = { ...base, ...secondaryUpdates };
  if (existing) {
    await trx('property_preference_overrides')
      .where({ id: existing.id })
      .update({ overrides: JSON.stringify(nextOverrides), updated_at: trx.fn.now() });
  } else {
    await trx('property_preference_overrides').insert({
      property_id: propertyId,
      customer_id: customerId,
      overrides: JSON.stringify(nextOverrides),
    });
  }
  await syncSecondaryAccessCodes(trx, customerId, propertyId, secondaryUpdates, {
    previousOverrides: base,
    adminUserId,
  });
  return { previous: previousEffective, next: nextOverrides };
}

/**
 * Preserves both homes' preferences during a primary-home flip.
 * Call `preparePrimaryFlipPreferences` BEFORE moved-home fanout clears `property_preferences`,
 * then `finishPrimaryFlipPreferences` AFTER fanout so the promoted home's saved overrides
 * land on `property_preferences` while the demoted home's preferences move to its override row.
 */
async function preparePrimaryFlipPreferences(trx, customerId, { oldPrimaryId = null, newPrimaryId = null } = {}) {
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['property-preferences', String(customerId)],
  );
  const primaryRow = await trx('property_preferences').where({ customer_id: customerId }).first();
  const newPrimaryOverride = newPrimaryId
    ? await trx('property_preference_overrides')
      .where({ property_id: newPrimaryId, customer_id: customerId })
      .forUpdate()
      .first('id', 'overrides')
    : null;

  if (oldPrimaryId && primaryRow) {
    const oldSnapshot = extractPropertyFieldsFromPrimary(primaryRow);
    const existingOld = await trx('property_preference_overrides')
      .where({ property_id: oldPrimaryId, customer_id: customerId })
      .forUpdate()
      .first('id');
    if (existingOld) {
      await trx('property_preference_overrides')
        .where({ id: existingOld.id })
        .update({ overrides: JSON.stringify(oldSnapshot), updated_at: trx.fn.now() });
    } else {
      await trx('property_preference_overrides').insert({
        property_id: oldPrimaryId,
        customer_id: customerId,
        overrides: JSON.stringify(oldSnapshot),
      });
    }
  }

  let promotedOverrides = null;
  if (newPrimaryOverride) {
    promotedOverrides = hydrateJsonFields({ ...(newPrimaryOverride.overrides || {}) });
    await trx('property_preference_overrides').where({ id: newPrimaryOverride.id }).del();
  }
  return { promotedOverrides };
}

async function finishPrimaryFlipPreferences(trx, customerId, { promotedOverrides = null } = {}) {
  if (!promotedOverrides || typeof promotedOverrides !== 'object') return;
  const patch = {};
  for (const [k, v] of Object.entries(promotedOverrides)) {
    if (!PRIMARY_PROMOTION_COLS.has(k)) continue;
    patch[k] = v;
  }
  if (!Object.keys(patch).length) return;
  normalizeUpdatesForStorage(patch);
  const exists = await trx('property_preferences').where({ customer_id: customerId }).first('id');
  if (exists) {
    await trx('property_preferences')
      .where({ customer_id: customerId })
      .update({ ...patch, updated_at: trx.fn.now() });
  } else {
    await trx('property_preferences').insert({ customer_id: customerId, ...patch });
  }
}

async function foldSameAddressPromotionOverrides(trx, customerId, newPrimaryId) {
  if (!newPrimaryId) return;
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['property-preferences', String(customerId)],
  );
  const overrideRow = await trx('property_preference_overrides')
    .where({ property_id: newPrimaryId, customer_id: customerId })
    .forUpdate()
    .first('id', 'overrides');
  if (!overrideRow) return;
  const promotedOverrides = hydrateJsonFields({ ...(overrideRow.overrides || {}) });
  await trx('property_preference_overrides').where({ id: overrideRow.id }).del();
  await finishPrimaryFlipPreferences(trx, customerId, { promotedOverrides });
}

module.exports = {
  hydrateJsonFields,
  mergeEffectiveSecondary,
  resolveTargetProperty,
  readEffectivePreferences,
  readDayPreferences,
  readEffectiveSecondaryForUpdate,
  readAllCustomerAccessCodeSources,
  writeSecondaryPreferences,
  syncSecondaryAccessCodes,
  preparePrimaryFlipPreferences,
  finishPrimaryFlipPreferences,
  foldSameAddressPromotionOverrides,
};
