'use strict';

/**
 * The "Customer info" card on a visit (owner 2026-12-21): sprinkler settings and pets, read and saved from the visit by
 * the assigned technician or an admin. Nothing else is readable or writable here: no gate codes, prices, lawn size,
 * notification or billing fields. Nothing is sent to anyone.
 *
 * Which home: the facts belong to the home the visit is at. The primary home's facts are property_preferences; a second
 * home's are its own property_preference_overrides row (property-preferences-store.js), shown only when saved for that
 * home, never borrowed from the primary. A visit that cannot be matched to one home shows no facts and takes no save.
 *
 * Stale guard: each section carries a `version`, a digest of what the reader was shown. A save whose version no longer
 * matches is 409 with the current facts and writes nothing, so two phones (or the customer's app) never overwrite each
 * other unseen. A blank value is ignored; removing a saved value takes its name in `clear`.
 */
const { createHmac } = require('crypto');
const { normalizeRuntimeInputs } = require('@waves/irrigation-runtime');
const config = require('../config');
const Schema = require('./property-preferences-schema');
const Store = require('./property-preferences-store');
const Scope = require('./technician-visit-scope');
const Timer = require('./controller-timer');
const Confirm = require('./irrigation-schedule-confirmation');
const { customerCodeRedactor } = require('./customer-code-redactor');
const { parsePets } = require('./pet-name-line');
const { recordAuditEvent } = require('./audit-log');
const { excludeHeld } = require('./visit-hold');

// What says which home a visit is at.
const HOME_COLUMNS = ['property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip'];
const VISIT_COLUMNS = ['id', 'customer_id', 'technician_id', 'status', 'scheduled_date', ...HOME_COLUMNS];
const CUSTOMER_COLUMNS = ['id', 'waveguard_tier', 'lawn_type', 'address_line1', 'address_line2', 'city', 'zip'];
const SPRINKLER_FIELDS = {
  irrigationInchesPerWeek: 'Inches per week must be a number from 0 to 5.',
  irrigationRunMinutes: 'Minutes per zone must be a whole number from 1 to 240.',
  irrigationZones: 'Zones must be a whole number from 0 to 100.',
  irrigationControllerBrand: 'Pick a timer brand from the list.',
  irrigationControllerModel: 'Pick a timer model from the list.',
  wateringDays: 'Pick watering days from the list.',
};
const PET_KINDS = ['Dog', 'Cat', 'Birds', 'Grass eater', 'Fish pond', 'Beehives', 'Other'];
const MAX_PETS = 20;
// The line the dog flag's "Right, save to file" tap writes (visit-access-flags.js): a real list replaces it.
const TAP_PET_LINE = /^Animal on property \(tech confirmed \d{1,2}\/\d{1,2}\)$/;
const NO_HOME = "This visit isn't matched to one of the customer's homes, so there is nothing to show or change here. Ask the office to fix the visit's address.";
const HIDDEN_PART = 'Part of this is hidden from you, so only the office can change or remove it.';
const HIDDEN_MARK = /\[(?:redacted|code)\]/i;
const CODE_IN_TEXT = 'Leave gate and door codes out of this. If a code is already in it, ask the office to change it.';

const refuse = (status, error, extra = {}) => Object.assign(new Error(error), { refusal: { status, body: { error, ...extra } } });
const numberOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const textOf = (v) => (typeof v === 'string' ? v.trim() : '');
const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
// Keyed: a version covers saved text a technician may not read, and a plain digest of known words around a short code
// would let the code be worked out.
const digest = (...parts) => createHmac('sha256', `visit-customer-info:${config.jwt.secret}`).update(JSON.stringify(parts)).digest('hex').slice(0, 32);

// A technician never reads a code through this card, whatever the visit's day; an admin reads the text as saved.
const redactorFor = async (conn, req, customerId) => (Scope.isTechnicianRequest(req) ? customerCodeRedactor(conn, customerId) : (value) => value);

// { propertyId, isSecondary, place } for the home this visit is at, or null when it cannot be told. `place` names the
// home itself, so facts read at one address are never saved over another after a move or a change of main home.
const placeOf = (home) => [home?.id, home?.address_line1, home?.address_line2, home?.city, home?.zip].map((part) => part || null);
async function resolveVisitHome(conn, visit, customer) {
  const byCustomer = await Scope.loadActiveHomesByCustomerIds(conn, [visit.customer_id]);
  if (!byCustomer) return null;
  const homes = byCustomer.get(visit.customer_id) || [];
  if (await Scope.visitMatchesPrimaryHomeForTechAccess(conn, visit, homes, customer)) {
    return { propertyId: null, isSecondary: false, place: [homes.find((h) => h.is_primary)?.id || null, ...placeOf(customer)] };
  }
  const home = homes.length > 1 && homes.find((h) => !h.is_primary && String(h.id) === String(visit.property_id));
  return home && Scope.visitStampMatchesHome(visit, home) ? { propertyId: home.id, isSecondary: true, place: placeOf(home) } : null;
}

// The facts saved for that home itself. A second home's row holds only what was saved for it.
async function loadHomePrefs(conn, customerId, home) {
  if (!home.isSecondary) return conn('property_preferences').where({ customer_id: customerId }).first();
  const effective = await Store.readEffectivePreferences(conn, customerId, home.propertyId);
  if (effective.error) throw refuse(409, NO_HOME, { code: 'home_unknown' });
  return effective.explicitOverrides;
}

// What is saved for the very home this visit is at, or null when that home cannot be told. For words said aloud there.
async function readVisitHomePrefs(conn, visit) {
  const customer = await conn('customers').where({ id: visit.customer_id }).first(...CUSTOMER_COLUMNS);
  const home = customer && await resolveVisitHome(conn, visit, customer);
  const prefs = home && await loadHomePrefs(conn, visit.customer_id, home);
  return prefs ? require('./call-notes-by-house').loadPrefsForVisit(conn, { customer_id: visit.customer_id, ...prefs }) : null;
}

function sprinklerView(prefs) {
  const days = Store.hydrateJsonFields({ watering_days: prefs?.watering_days }).watering_days;
  return {
    irrigationInchesPerWeek: numberOrNull(prefs?.irrigation_inches_per_week),
    irrigationRunMinutes: numberOrNull(prefs?.irrigation_run_minutes),
    irrigationZones: numberOrNull(prefs?.irrigation_zones),
    irrigationControllerBrand: prefs?.irrigation_controller_brand ?? null,
    irrigationControllerModel: prefs?.irrigation_controller_model ?? null,
    // The runtime's own reading, so "Monday" or "Thurs" from an older form is that day here too.
    wateringDays: normalizeRuntimeInputs({ wateringDays: days }).wateringDays || [],
  };
}

// Stored rows, padded to the count on file: "2 pets" with no names is two rows with nothing filled in.
function storedPets(prefs) {
  const rows = parsePets(prefs?.pets_structured).filter((pet) => pet && typeof pet === 'object');
  const missing = Math.min(Number(prefs?.pet_count) || 0, MAX_PETS) - rows.length;
  return missing > 0 ? [...rows, ...Array.from({ length: missing }, () => ({}))] : rows;
}
const petKind = (pet) => textOf(pet.type) || textOf(pet.species);

function petsView(prefs, redact) {
  return {
    pets: storedPets(prefs).map((pet) => ({ name: redact(textOf(pet.name)), type: redact(petKind(pet)), breed: redact(textOf(pet.breed)) })),
    petsSecuredPlan: redact(textOf(prefs?.pets_secured_plan)),
    petDetails: redact(textOf(prefs?.pet_details)),
  };
}

// Everything on file about the pets, shown on the card or not, so an older card never saves over details it did not show.
const petRecord = (prefs) => [Number(prefs?.pet_count) || 0, prefs?.pets_secured_plan || '', prefs?.pet_details || '', storedPets(prefs)
  .map((pet) => Object.keys(pet).sort().map((field) => [field, pet[field]]))];

function shapeInfo({ req, visit, home, prefs, showInches, redact }) {
  const base = { customerId: visit.customer_id, editable: false, reason: null };
  if (!home) return { ...base, reason: NO_HOME };
  const finished = Scope.isTechnicianRequest(req) && visit.status === 'completed';
  const sprinklers = sprinklerView(prefs);
  const shown = { ...sprinklers, irrigationInchesPerWeek: showInches ? sprinklers.irrigationInchesPerWeek : null };
  const movedAt = prefs?.irrigation_home_changed_at ? new Date(prefs.irrigation_home_changed_at).toISOString() : null;
  const key = [visit.customer_id, home.place, movedAt];
  const confirmed = Confirm.parseConfirmedFields(prefs?.irrigation_confirmed_fields);
  const pets = petsView(prefs, redact);
  return {
    ...base,
    editable: !finished,
    reason: finished ? 'This visit is finished. Ask the office to change these.' : null,
    secondHome: home.isSecondary,
    sprinklers: {
      ...shown,
      showInches,
      // Numbers shown here that were saved at the customer's last address and not yet checked at this one.
      fromLastHome: Boolean(movedAt) && Confirm.IRRIGATION_SIZING_FIELDS
        .some((f) => f !== 'irrigation_system_type' && !isBlank(shown[Schema.snakeToCamel(f)]) && !confirmed.includes(f)),
      // Only a technician's save counts as a check at the timer.
      canConfirm: Scope.isTechnicianRequest(req),
      // Not shown here but changed by a save: the timer's phone-app answer, and which numbers were checked at this home.
      version: digest('sprinklers', key, sprinklers, Timer.controllerTimerKey(prefs), Confirm.IRRIGATION_SIZING_FIELDS.filter((f) => confirmed.includes(f))),
    },
    pets: { ...pets, version: digest('pets', key, petRecord(prefs)) },
  };
}

const liveCustomer = (conn, id) => conn('customers').where({ id }).whereNull('deleted_at').first(CUSTOMER_COLUMNS);
const visitRefusal = (req) => (Scope.isTechnicianRequest(req)
  ? refuse(403, 'Not assigned to this service', { code: 'service_not_assigned' })
  : refuse(404, 'Scheduled service not found'));
// A visit on hold is off the technician's route, so it is not theirs to read or change here either.
const scopedVisit = (conn, req, visitId) => conn('scheduled_services')
  .where({ 'scheduled_services.id': visitId })
  .modify((q) => Scope.technicianCurrentVisitFilter(req, q))
  .modify((q) => excludeHeld(q, 'scheduled_services', Scope.isTechnicianRequest(req)))
  .first(VISIT_COLUMNS.map((c) => `scheduled_services.${c}`));

async function readVisitCustomerInfo(conn, req, visitId) {
  const visit = await scopedVisit(conn, req, visitId);
  if (!visit) throw visitRefusal(req);
  const customer = visit.customer_id && await liveCustomer(conn, visit.customer_id);
  if (!customer) return { customerId: null, editable: false, reason: 'This visit has no customer on file.' };
  const home = await resolveVisitHome(conn, visit, customer);
  const prefs = home ? await loadHomePrefs(conn, visit.customer_id, home) : null;
  const redact = await redactorFor(conn, req, visit.customer_id);
  // A failed lawn lookup hides the field; the save checks again and refuses.
  const showInches = home ? await Schema.customerQualifiesForLawnInches(customer).catch(() => false) : false;
  // The main home can change without the visit changing: the facts read above must still be this home's.
  const customerNow = await liveCustomer(conn, visit.customer_id);
  const homeNow = customerNow && await resolveVisitHome(conn, visit, customerNow);
  // The last read before the answer: facts read for a visit reassigned or moved to another customer meanwhile are never sent.
  const still = await scopedVisit(conn, req, visitId);
  if (!still || String(still.customer_id) !== String(visit.customer_id)) throw visitRefusal(req);
  const moved = HOME_COLUMNS.some((column) => String(still[column] ?? '') !== String(visit[column] ?? ''));
  if (moved || String(homeNow?.place) !== String(home?.place)) throw refuse(409, 'This visit just changed. Load it again.', { code: 'visit_changed' });
  return shapeInfo({ req, visit: still, home, prefs, showInches, redact });
}

function timerColumns(value, stored) {
  if (!('irrigationControllerBrand' in value) && !('irrigationControllerModel' in value)) return {};
  const was = Timer.controllerTimerOf(stored);
  const brand = 'irrigationControllerBrand' in value ? value.irrigationControllerBrand : was.irrigation_controller_brand;
  const sameBrand = brand === was.irrigation_controller_brand;
  const keptModel = sameBrand ? was.irrigation_controller_model : null;
  const model = 'irrigationControllerModel' in value ? value.irrigationControllerModel : keptModel;
  // The phone-app answer is about one box: it stays only when the box is the same.
  const sameBox = sameBrand && model === was.irrigation_controller_model;
  const next = {
    irrigation_controller_brand: brand,
    irrigation_controller_model: model,
    irrigation_controller_app: sameBox ? was.irrigation_controller_app : null,
  };
  const [problem] = Timer.settleControllerTimer(next, { stored, seen: Timer.controllerTimerKey(stored) });
  if (problem) throw refuse(400, problem.message);
  return next;
}

function sprinklerColumns({ changes, clear, stored }) {
  const sent = Object.fromEntries(Object.entries(changes).filter(([, v]) => !isBlank(v)));
  const schemas = Object.fromEntries(Object.keys(SPRINKLER_FIELDS).map((f) => [f, Schema.PREFS_FIELD_SCHEMAS[f]]));
  const { value, rejected } = Schema.validatePrefsBody(schemas, sent);
  if (rejected.length) throw refuse(400, SPRINKLER_FIELDS[rejected[0].field]);
  for (const field of clear) value[field] = field === 'wateringDays' ? [] : null;
  const columns = { ...Schema.transformKeys(value, Schema.camelToSnake), ...timerColumns(value, stored) };
  // Any sprinkler edit means a system exists (owner 2026-08-27: no toggle).
  if (Confirm.IRRIGATION_INPUT_FIELDS.some((f) => f in columns)) columns.irrigation_system = true;
  return columns;
}

const RELOAD_PETS = 'Reload this card, then edit the pets again.';
const isTextOrMissing = (value) => value === undefined || value === null || typeof value === 'string';
const isPetField = (field) => field === 'name' || field === 'type';
// A row as this card sends it: { from, name, type, clear }. `from` is the saved pet's place in the list, null for a new pet.
function savedPetOf(row, rows) {
  const shaped = Object(row) === row && !Array.isArray(row) && [row.name, row.type].every(isTextOrMissing) && [].concat(row.clear || []).every(isPetField);
  if (!shaped) throw refuse(400, RELOAD_PETS);
  if (row.from === null) return {};
  if (!Number.isInteger(row.from) || !(row.from in rows)) throw refuse(400, RELOAD_PETS);
  return rows[row.from];
}

// What a row does to one saved value: a blank or missing one keeps it, unless the row names it in `clear`.
function petChange(row, field, shown) {
  const sent = textOf(row[field]);
  const next = sent || ([].concat(row.clear || []).includes(field) ? '' : shown);
  return { next, changed: next !== shown };
}

// One edited row over the stored one, so breed, temperament and where the pet lives are kept.
function mergedPet(row, rows, redact) {
  const before = savedPetOf(row, rows);
  const name = petChange(row, 'name', redact(textOf(before.name)));
  const type = petChange(row, 'type', redact(petKind(before)));
  const next = !Object.keys(before).length ? { name: '', type: '', breed: '', indoor: '', temperament: '' } : { ...before };
  if (name.changed) {
    keepHidden([before.name], redact);
    if (name.next.length > 60) throw refuse(400, 'A pet name can be at most 60 characters.');
    if (redact(name.next) !== name.next || HIDDEN_MARK.test(name.next)) throw refuse(400, CODE_IN_TEXT);
    next.name = name.next;
  }
  if (type.changed) {
    keepHidden([before.type, before.species, before.breed], redact);
    if (type.next && !PET_KINDS.includes(type.next)) throw refuse(400, 'Pick the kind of pet from the list.');
    next.type = type.next;
    if (!type.next) delete next.species;
    // A breed belongs to the old kind. "dog" picked as "Dog" is the same kind, and so is a kind filled in for the first time.
    const was = petKind(before).toLowerCase();
    if (was && next.breed && was !== type.next.toLowerCase()) next.breed = '';
  }
  return next;
}

// Saved text with a part this person cannot see is the office's to change or remove.
function keepHidden(values, redact) {
  if (values.map(textOf).some((value) => redact(value) !== value)) throw refuse(400, HIDDEN_PART);
}
const petText = (pet) => Object.values(pet);

function petListColumns(list, rows, stored, redact) {
  if (!Array.isArray(list) || list.length > MAX_PETS) throw refuse(400, `Save at most ${MAX_PETS} pets.`);
  const kept = list.map((row) => row?.from).filter((from) => from !== null && from !== undefined);
  if (new Set(kept).size !== kept.length) throw refuse(400, RELOAD_PETS);
  const merged = list.map((row) => mergedPet(row, rows, redact));
  keepHidden(rows.filter((_, from) => !kept.includes(from)).flatMap(petText), redact);
  // A count on file can be higher than the rows this card shows: those pets are still there.
  const notShown = Math.max(0, (Number(stored?.pet_count) || 0) - rows.length);
  return {
    pets_structured: merged,
    pet_count: merged.length + notShown,
    ...(TAP_PET_LINE.test(textOf(stored?.pet_details)) ? { pet_details: null } : {}),
  };
}

function petColumns({ changes, clear, stored, redact }) {
  if (clear.includes('pets')) {
    // "No pets here" empties every pet fact the technician's brief reads: the list, the count, the note and the plan.
    keepHidden([stored?.pet_details, stored?.pets_secured_plan, ...storedPets(stored).flatMap(petText)], redact);
    return { pets_structured: [], pet_count: 0, pet_details: null, pets_secured_plan: null };
  }
  const columns = {};
  if (!isTextOrMissing(changes.petsSecuredPlan)) throw refuse(400, 'The plan must be text.');
  const plan = textOf(changes.petsSecuredPlan);
  if (plan && plan !== redact(textOf(stored?.pets_secured_plan))) {
    if (plan.length > 2000) throw refuse(400, 'The plan can be at most 2,000 characters.');
    if (redact(plan) !== plan || HIDDEN_MARK.test(plan)) throw refuse(400, CODE_IN_TEXT);
    columns.pets_secured_plan = plan;
  }
  if (clear.includes('petsSecuredPlan')) columns.pets_secured_plan = null;
  if ('pets_secured_plan' in columns) keepHidden([stored?.pets_secured_plan], redact);
  if (!isBlank(changes.pets)) Object.assign(columns, petListColumns(changes.pets, storedPets(stored), stored, redact));
  return columns;
}

const SECTIONS = {
  sprinklers: { fields: Object.keys(SPRINKLER_FIELDS), columns: sprinklerColumns },
  pets: { fields: ['pets', 'petsSecuredPlan'], columns: petColumns },
};

function parseSave(body) {
  const { section, version, customerId, changes = {}, clear = [] } = body || {};
  const spec = Object.prototype.hasOwnProperty.call(SECTIONS, String(section)) ? SECTIONS[section] : null;
  const shaped = spec && typeof version === 'string' && changes && typeof changes === 'object' && !Array.isArray(changes) && Array.isArray(clear);
  if (!shaped || [...Object.keys(changes), ...clear].some((f) => !spec.fields.includes(f))) {
    throw refuse(400, 'That is not something this card can save.');
  }
  return { section, version, customerId, changes, clear, spec };
}

// The visit, its customer and its home, locked in the house order: preference lock, customer, visit.
async function lockForSave(trx, req, visitId, input) {
  const peek = await scopedVisit(trx, req, visitId);
  if (!peek) throw visitRefusal(req);
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(peek.customer_id)]);
  const customer = await trx('customers').where({ id: peek.customer_id }).whereNull('deleted_at').forShare().first(CUSTOMER_COLUMNS);
  const visit = await Scope.lockOwnedLiveVisit(trx, req, visitId, VISIT_COLUMNS);
  // Put on hold while this waited for the row.
  if (!await scopedVisit(trx, req, visitId)) throw visitRefusal(req);
  const sameCustomer = customer && [visit.customer_id, input.customerId].every((id) => String(id) === String(peek.customer_id));
  if (!sameCustomer) throw refuse(409, 'This visit now belongs to another customer. Reload it.', { code: 'customer_changed' });
  const home = await resolveVisitHome(trx, visit, customer);
  if (!home) throw refuse(409, NO_HOME, { code: 'home_unknown' });
  return { visit, customer, home };
}

async function writePrimary(trx, req, customerId, stored, columns) {
  const row = Schema.normalizeUpdatesForStorage({ ...columns });
  if (!Scope.isTechnicianRequest(req)) {
    // An office edit is not a check at the timer: a changed number goes back to unconfirmed (admin-customers.js does the same).
    const changed = Confirm.changedSizingFields(stored || {}, columns);
    if (stored && changed.length) row.irrigation_confirmed_fields = Confirm.unconfirmedFieldsRaw(trx, changed);
  }
  await trx('property_preferences').where({ customer_id: customerId }).update({ ...row, updated_at: trx.fn.now() });
  if (Scope.isTechnicianRequest(req)) {
    // The technician reads these at the timer, so they are confirmed for this home (owner 2026-12-07).
    await Confirm.confirmIrrigationFields(trx, customerId, Confirm.IRRIGATION_SIZING_FIELDS.filter((f) => !isBlank(columns[f])));
  }
}

// A second home takes what it has no answer of its own for from the main home. Once anything about its pets is saved,
// none of the main home's pet facts are about them: the pets, the count, the note and the plan are its own.
function ownPetFacts(stored, section, columns) {
  if (section !== 'pets') return columns;
  const own = Object.fromEntries(['pets_structured', 'pet_count', 'pet_details', 'pets_secured_plan'].map((field) => [field, stored?.[field] ?? null]));
  return { ...own, ...columns };
}

async function auditSave(trx, req, { visit, home, section, columns }) {
  await recordAuditEvent({
    trx,
    critical: true,
    actor_type: Scope.isTechnicianRequest(req) ? 'technician' : 'admin',
    actor_id: req.technicianId || null,
    action: 'customer.visit_info.updated',
    resource_type: 'customer',
    resource_id: visit.customer_id,
    // Field names only, never the values.
    metadata: { visit_id: visit.id, property_id: home.propertyId, section, fields: Object.keys(columns) },
    ip_address: req.ip,
    user_agent: req.get('user-agent') || null,
  });
}

/** Saves one section. Returns the card's facts as they are now; throws a `refusal` ({ status, body }) and writes nothing. */
async function saveVisitCustomerInfo(db, req, visitId, body) {
  const input = parseSave(body);
  return db.transaction(async (trx) => {
    const { visit, customer, home } = await lockForSave(trx, req, visitId, input);
    if (!home.isSecondary) {
      // The row exists and is locked before the versions are compared: some writers lock only the row, and a missing row
      // cannot be locked. A save with nothing in it creates no row.
      if (input.clear.length || !Object.values(input.changes).every(isBlank)) await trx('property_preferences').insert({ customer_id: visit.customer_id }).onConflict('customer_id').ignore();
      await trx('property_preferences').where({ customer_id: visit.customer_id }).forUpdate().first('id');
    }
    const stored = await loadHomePrefs(trx, visit.customer_id, home);
    // Judged under the locks, on this connection. Its own savepoint: a failed lookup must not end the save.
    const showInches = await trx.transaction((sp) => Schema.customerQualifiesForLawnInches(customer, sp)).catch(() => null);
    const redact = await redactorFor(trx, req, visit.customer_id);
    const current = shapeInfo({ req, visit, home, prefs: stored, showInches: showInches === true, redact });
    if (current[input.section].version !== input.version) {
      throw refuse(409, 'Someone else changed this while you had it open.', { code: 'info_changed', info: current });
    }
    const touchesInches = !isBlank(input.changes.irrigationInchesPerWeek) || input.clear.includes('irrigationInchesPerWeek');
    if (touchesInches && showInches !== true) {
      throw showInches === null
        ? refuse(503, "Couldn't check this customer's lawn service just now. Try again.")
        : refuse(400, 'Inches per week is only kept for lawn customers.');
    }
    const columns = input.spec.columns({ ...input, stored, redact });
    if (!Object.keys(columns).length) return current;
    if (home.isSecondary) {
      const primaryRow = await trx('property_preferences').where({ customer_id: visit.customer_id }).first();
      await Store.writeSecondaryPreferences(trx, visit.customer_id, home.propertyId, ownPetFacts(stored, input.section, columns), { primaryRow: primaryRow || null });
    } else {
      await writePrimary(trx, req, visit.customer_id, stored, columns);
    }
    await auditSave(trx, req, { visit, home, section: input.section, columns });
    const prefs = await loadHomePrefs(trx, visit.customer_id, home);
    return shapeInfo({ req, visit, home, prefs, showInches: showInches === true, redact });
  });
}

module.exports = { readVisitHomePrefs, readVisitCustomerInfo, saveVisitCustomerInfo, refuse, scopedVisit, visitRefusal };
