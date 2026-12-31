/**
 * The home preferences a technician reads and changes for a customer on their route (owner 2026-12-30): pets, scheduling, lawn,
 * sprinklers, new sod, HOA and sensitivities. Access codes and notes, and the dates a home stands empty, stay with the visit
 * (owner 2026-10-05, 2026-11-04): never sent here, and never changed from here.
 */
const db = require('../../models/db');
const AwayWatch = require('../away-watch');
const scope = require('../technician-visit-scope');
const { homesOnRoute } = require('./tech-customer-home');

const TECH_360_STRIPPED_PREFERENCE_FIELDS = [
  'property_gate_code', 'neighborhood_gate_code', 'garage_code', 'lockbox_code',
  'side_gate_access', 'parking_notes', 'access_notes', 'special_instructions',
  'away_mode_until', 'blackout_start', 'blackout_end',
];
const REDACTED_TEXT = ['pets_secured_plan', 'pet_details', 'chemical_sensitivity_details'];
const NEVER_CHANGED = [...TECH_360_STRIPPED_PREFERENCE_FIELDS, 'away_watch_from', 'away_watch_until'];
const camel = (field) => field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

function preferencesForTechnician(preferences, knownCodes) {
  if (!preferences) return preferences;
  const safe = { ...AwayWatch.stripAwayWatchDates(preferences) };
  for (const field of TECH_360_STRIPPED_PREFERENCE_FIELDS) delete safe[field];
  for (const field of REDACTED_TEXT) {
    if (typeof safe[field] === 'string') safe[field] = scope.redactFreeTextAccessCodes(safe[field], knownCodes);
  }
  return safe;
}

const preferencesForCaller = (req, preferences) => (scope.isTechnicianRequest(req)
  ? preferencesForTechnician(preferences, scope.collectStoredAccessCodes(preferences)) : preferences);

// Before the save: what a technician never changes is dropped, and a text shown with a code blanked out is not saved back over it.
function technicianPreferenceInput(req, res, next) {
  if (!scope.isTechnicianRequest(req)) return next();
  const body = { ...req.body };
  for (const field of NEVER_CHANGED) { delete body[field]; delete body[camel(field)]; }
  const blanked = REDACTED_TEXT.flatMap((field) => [field, camel(field)]).filter((name) => /\[redacted\]/i.test(String(body[name] ?? '')));
  if (blanked.length) {
    const message = 'This text has a gate code in it that you cannot see here. Ask the office to change it.';
    return res.status(400).json({ error: message, rejected: blanked.map((name) => ({ field: camel(name), message })) });
  }
  req.body = body;
  return next();
}

// Another home on the account only when the technician has a visit there.
async function homeIsTheirs(conn, req, customerId, propertyId) {
  if (!propertyId || !scope.isTechnicianRequest(req)) return true;
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true });
  return (await homesOnRoute(req, customerId, homes, conn)).some((home) => home.id === propertyId);
}
const mayReadHome = (req, customerId, propertyId) => homeIsTheirs(db, req, customerId, propertyId);
const lockOwnHome = async (trx, req, customerId, propertyId) => await scope.lockOwnCustomer(trx, req, customerId)
  && homeIsTheirs(trx, req, customerId, propertyId);

module.exports = {
  TECH_360_STRIPPED_PREFERENCE_FIELDS, preferencesForTechnician, preferencesForCaller, technicianPreferenceInput, mayReadHome, lockOwnHome,
};
