/**
 * The home preferences a technician reads and changes for a customer on their route (owner 2026-12-30): pets, scheduling, lawn,
 * sprinklers, new sod, HOA and sensitivities. Access codes and notes, and the dates a home stands empty, stay with the visit
 * (owner 2026-10-05, 2026-11-04): never sent here, and never changed from here.
 */
const { isDeepStrictEqual } = require('node:util');
const db = require('../../models/db');
const AwayWatch = require('../away-watch');
const scope = require('../technician-visit-scope');
const { customerCodeRedactor } = require('../customer-code-redactor');
const { homesOnRoute } = require('./tech-customer-home');

const TECH_360_STRIPPED_PREFERENCE_FIELDS = [
  'property_gate_code', 'neighborhood_gate_code', 'garage_code', 'lockbox_code',
  'side_gate_access', 'parking_notes', 'access_notes', 'special_instructions',
  'away_mode_until', 'blackout_start', 'blackout_end',
];
const NEVER_CHANGED = [...TECH_360_STRIPPED_PREFERENCE_FIELDS, 'away_watch_from', 'away_watch_until'];
const camel = (field) => field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

// People type a code into any text, so every text is read through `hide`, nested ones too. Only a value that is a whole date,
// date and time or id, a clock time in a time column, or how much of the lawn the sod covers (the holds go by it) is not text.
const NOT_TEXT = /^(?:(?:19|20)\d{2}-(?:0\d|1[0-2])-[0-3]\d(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const isClockTime = (key, value) => /_(?:time|start|end)$/.test(key) && /^\d{2}:\d{2}:\d{2}$/.test(value);
function hideIn(value, hide, key = '') {
  if (typeof value === 'string') return NOT_TEXT.test(value) || key === 'sod_covers' || isClockTime(key, value) ? value : hide(value);
  if (Array.isArray(value)) return value.map((item) => hideIn(item, hide));
  if (value?.constructor !== Object) return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hideIn(item, hide, name)]));
}
// What this caller may read of a customer's facts: the office all of it, a technician with every code on file blanked out.
async function codeHider(req, customerId, conn = db) {
  if (!scope.isTechnicianRequest(req)) return (value) => value;
  const hide = await customerCodeRedactor(conn, customerId);
  return (value, field) => hideIn(value, hide, field);
}

function preferencesForTechnician(preferences, hide) {
  if (!preferences) return preferences;
  const safe = { ...AwayWatch.stripAwayWatchDates(preferences) };
  for (const field of TECH_360_STRIPPED_PREFERENCE_FIELDS) delete safe[field];
  return hideIn(safe, hide);
}

const preferencesForCaller = async (req, customerId, preferences) => (scope.isTechnicianRequest(req)
  ? preferencesForTechnician(preferences, await customerCodeRedactor(db, customerId)) : preferences);

// Before the save: what a technician never changes is dropped.
function technicianPreferenceInput(req, res, next) {
  if (!scope.isTechnicianRequest(req)) return next();
  req.body = { ...req.body };
  for (const field of NEVER_CHANGED) { delete req.body[field]; delete req.body[camel(field)]; }
  return next();
}

const HIDDEN_PART = 'This text has a gate code in it that you cannot see here. Ask the office to change it.';
const parsed = (value) => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value.trim(); }
};
// Under the write lock: a saved text with a code this technician cannot see is the office's to change, so it never reaches the
// write. Sent back as it was shown, nothing is said; changed or cleared, the save says why (`outcome.hiddenRejected`).
// Answers the check for a settled record: refused whole when it would change such a text on its own, as a cleared sod date
// does to the area.
async function keepHiddenTexts(trx, req, customerId, { stored, updates, outcome }) {
  const hide = await codeHider(req, customerId, trx);
  outcome.hiddenRejected = [];
  if (!scope.isTechnicianRequest(req)) return (record) => record;
  const hides = (field) => !isDeepStrictEqual(hide(stored?.[field], field), stored?.[field]);
  for (const [field, sent] of Object.entries(updates)) {
    if (!hides(field) && !/\[redacted\]/i.test(JSON.stringify(sent))) continue;
    delete updates[field];
    if (!isDeepStrictEqual(parsed(hide(stored?.[field], field)), parsed(sent))) outcome.hiddenRejected.push({ field: camel(field), message: HIDDEN_PART });
  }
  // The warning goes with its details: not switched off by a change to them that was refused.
  if (outcome.hiddenRejected.some(({ field }) => field === 'chemicalSensitivityDetails')) delete updates.chemical_sensitivities;
  return (record) => {
    const field = Object.keys(record.columns || {}).find((name) => hides(name) && record.columns[name] !== stored[name]);
    return field ? { ok: false, field: camel(field), message: HIDDEN_PART } : record;
  };
}

// Another home on the account only when the technician has a visit there.
async function homeIsTheirs(conn, req, customerId, propertyId, options) {
  if (!propertyId || !scope.isTechnicianRequest(req)) return true;
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true });
  return (await homesOnRoute(req, customerId, homes, conn, options)).some((home) => home.id === propertyId);
}
const mayReadHome = (req, customerId, propertyId) => homeIsTheirs(db, req, customerId, propertyId);
const lockOwnHome = async (trx, req, customerId, propertyId) => await scope.lockOwnCustomer(trx, req, customerId)
  && homeIsTheirs(trx, req, customerId, propertyId, { lock: true });

module.exports = {
  TECH_360_STRIPPED_PREFERENCE_FIELDS, preferencesForTechnician, preferencesForCaller, codeHider, keepHiddenTexts,
  technicianPreferenceInput, mayReadHome, lockOwnHome,
};
