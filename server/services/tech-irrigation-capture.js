'use strict';

/**
 * Tech sprinkler-settings capture during lawn visits (owner ruling 2026-12-07).
 * Allows techs to record weekly inches and minutes/zone in 10 seconds inside
 * FastCompleteLawnSheet without overwriting existing customer entries when left
 * blank or overwriting the primary home from a secondary-property visit.
 * Legacy head-type payloads remain supported for older clients.
 */

const { MAX_RUN_MINUTES } = require('@waves/irrigation-runtime');
const {
  PREFS_FIELD_SCHEMAS,
  customerQualifiesForLawnInches,
} = require('./property-preferences-schema');
const { confirmIrrigationFields } = require('./irrigation-schedule-confirmation');
const {
  visitMatchesPrimaryHomeForTechAccess,
  loadActiveHomesByCustomerIds,
} = require('./technician-visit-scope');

const ALLOWED_HEADS = new Set(['spray', 'rotor', 'drip']);
const HEAD_PRESETS = Object.freeze({
  spray: ['spray'],
  rotor: ['rotor'],
  drip: ['drip'],
  spray_rotor: ['spray', 'rotor'],
});

const INCHES_INELIGIBLE_ERROR = 'This customer is not eligible for weekly-inches tracking (no WaveGuard lawn tier and no recent lawn-service evidence on file).';
const INCHES_ELIGIBILITY_LOOKUP_ERROR = "Couldn't verify this customer's lawn service just now — please try again.";

function parseInchesPerWeek(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { value: null, error: null };
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { value: null, error: 'irrigation_inches_per_week must be a number between 0 and 5' };
  }
  const { value, error } = PREFS_FIELD_SCHEMAS.irrigationInchesPerWeek
    .label('irrigation_inches_per_week')
    .validate(raw);
  if (error) {
    return { value: null, error: error.message };
  }
  return { value, error: null };
}

function parseRunMinutes(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return { value: null, error: null };
  let n = null;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > MAX_RUN_MINUTES) {
    return { value: null, error: `irrigation_run_minutes must be a whole number between 1 and ${MAX_RUN_MINUTES}` };
  }
  return { value: n, error: null };
}

function parseSystemType(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: null, error: null };
  let items = null;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (!key) return { value: null, error: null };
    items = Object.prototype.hasOwnProperty.call(HEAD_PRESETS, key) ? HEAD_PRESETS[key] : null;
  } else if (Array.isArray(raw)) {
    items = raw.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')).filter(Boolean);
    if (!items.length) return { value: null, error: null };
  }
  if (!Array.isArray(items) || !items.every((h) => ALLOWED_HEADS.has(h))) {
    return { value: null, error: 'irrigation_system_type must contain only: spray, rotor, drip' };
  }
  return { value: [...new Set(items)], error: null };
}

function parseTechIrrigationCapture(source = {}, { requireAny = false } = {}) {
  const errors = [];
  const inches = parseInchesPerWeek(source.irrigation_inches_per_week ?? source.irrigationInchesPerWeek);
  if (inches.error) errors.push(inches.error);
  const mins = parseRunMinutes(source.irrigation_run_minutes ?? source.irrigationRunMinutes);
  if (mins.error) errors.push(mins.error);
  const heads = parseSystemType(source.irrigation_system_type ?? source.irrigationSystemType);
  if (heads.error) errors.push(heads.error);
  if (requireAny && !errors.length && inches.value == null && mins.value == null && !heads.value) {
    errors.push('Provide weekly inches or minutes per zone');
  }
  return {
    errors,
    fields: {
      irrigation_inches_per_week: inches.value,
      irrigation_run_minutes: mins.value,
      irrigation_system_type: heads.value,
    },
  };
}

async function verifyVisitMatchesPrimaryHome(trx, customerId, serviceId) {
  if (!serviceId) return { ok: false, status: 400, error: 'serviceId is required' };
  const visit = await trx('scheduled_services')
    .where({ id: serviceId })
    .first(
      'id',
      'customer_id',
      'property_id',
      'source_estimate_id',
      'service_address_line1',
      'service_address_line2',
      'service_address_city',
      'service_address_state',
      'service_address_zip',
    );
  if (!visit || String(visit.customer_id) !== String(customerId)) {
    return { ok: false, status: 404, error: 'Visit not found for this customer' };
  }
  const customer = await trx('customers')
    .where({ id: customerId })
    .first('id', 'waveguard_tier', 'lawn_type', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  const homesByCustomer = await loadActiveHomesByCustomerIds(trx, [customerId]);
  const homes = homesByCustomer.get(String(customerId)) || [];
  const matches = await visitMatchesPrimaryHomeForTechAccess(trx, visit, homes, customer || null);
  if (!matches) {
    return { ok: false, status: 409, error: 'Sprinkler settings only apply to the customer primary home' };
  }
  return { ok: true, customer: customer || null };
}

async function checkInchesEligibility(customerId, customer) {
  let eligible;
  try {
    eligible = await customerQualifiesForLawnInches(customer || { id: customerId });
  } catch {
    return { ok: false, status: 503, error: INCHES_ELIGIBILITY_LOOKUP_ERROR };
  }
  if (!eligible) {
    return { ok: false, status: 400, error: INCHES_INELIGIBLE_ERROR };
  }
  return { ok: true };
}

function buildCapturePatch(checks) {
  const patch = {};
  const updated = [];
  if (checks.irrigation_inches_per_week != null) {
    patch.irrigation_inches_per_week = checks.irrigation_inches_per_week;
    updated.push('irrigation_inches_per_week');
  }
  if (checks.irrigation_run_minutes != null) {
    patch.irrigation_run_minutes = checks.irrigation_run_minutes;
    updated.push('irrigation_run_minutes');
  }
  if (Array.isArray(checks.irrigation_system_type) && checks.irrigation_system_type.length > 0) {
    patch.irrigation_system_type = JSON.stringify(checks.irrigation_system_type);
    updated.push('irrigation_system_type');
  }
  return { patch, updated };
}

async function applyTechIrrigationCaptureToPrefs({ trx, customerId, serviceId, checks }) {
  if (!trx || !customerId || !checks) return null;
  const { patch, updated } = buildCapturePatch(checks);
  if (!updated.length) return null;

  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    ['property-preferences', String(customerId)],
  );
  const homeCheck = await verifyVisitMatchesPrimaryHome(trx, customerId, serviceId);
  if (!homeCheck.ok) return homeCheck;

  if (checks.irrigation_inches_per_week != null) {
    const eligibility = await checkInchesEligibility(customerId, homeCheck.customer);
    if (!eligibility.ok) return eligibility;
  }

  const existing = await trx('property_preferences').where({ customer_id: customerId }).first('id');
  const now = new Date();
  if (existing) {
    await trx('property_preferences')
      .where({ customer_id: customerId })
      .update({ ...patch, irrigation_system: true, updated_at: now });
  } else {
    await trx('property_preferences').insert({
      customer_id: customerId,
      irrigation_system: true,
      ...patch,
      created_at: now,
      updated_at: now,
    });
  }
  await confirmIrrigationFields(trx, customerId, updated);
  return { ok: true, updated };
}

module.exports = {
  MAX_RUN_MINUTES,
  parseTechIrrigationCapture,
  verifyVisitMatchesPrimaryHome,
  applyTechIrrigationCaptureToPrefs,
};
