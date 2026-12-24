/**
 * Appointment texts per SAVED PROPERTY (app property scope, PR 3 of 4).
 *
 * The customer's notification_prefs row keeps deciding every appointment text
 * for the PRIMARY property and for unstamped visits — byte-for-byte today's
 * behavior. A visit stamped with a NON-primary saved property resolves its
 * five appointment toggles (+ "send these to me too") from that property:
 * its property_notification_prefs row where a toggle was chosen, else the
 * ruling-R1 default (own_home / family_home / unrecorded inherit the customer
 * row; rental_owned / managed_for_client start OFF). Delivery channels,
 * App-first choices and quiet hours stay on the customer row (#4057).
 *
 * Two gates, read at call time:
 *   GATE_APP_PROPERTY_SCOPE  — off: this module never reads the new table and
 *                              every resolver answers the customer row.
 *   GATE_APP_PROPERTY_TEXTS  — off (ruling R5): shadow mode. The property
 *                              decision is computed and recorded in
 *                              property_text_decisions next to the customer
 *                              decision; the customer decision is what sends.
 *                              on: the property decision is enforced.
 *
 * ONE EXCEPTION to the quiet default (GATE_FIRST_STOP_RUN_TEXT, first-stop-run.js): for the on-the-way and
 * arrived texts only (`trackText`), a home that is quiet by default may speak for a back-to-back run of the
 * customer's homes. A toggle the customer chose for the home, or turned off on their own row, always wins,
 * and a run that cannot be read leaves the home quiet. The 72-hour and 24-hour reminders have the same exception for a
 * customer's whole day (GATE_DAY_REMINDER_FIRST_STOP, reminder-day.js), and only the sender of that one text asks for it
 * (`lend`): every other reader keeps the quiet answer.
 *
 * Failure posture: a property lookup that FAILS (not "no property") answers
 * the customer row in shadow mode (today's behavior, logged) and THROWS under
 * enforcement — a sender must hold rather than text a rental whose toggles it
 * could not read. The shadow-log write is best-effort and never throws.
 */
const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { appPropertyScopeEnabled } = require('./account-properties');
const { SECONDARY_PROFILE_APPOINTMENT_TEXTS_OFF } = require('./customer-default-rows');
const { PROPERTY_RELATIONSHIPS } = require('../constants/property-relationships');

// The five appointment toggles = the columns the 2026-09-06 "start quiet"
// ruling already names for sibling profiles (customer-default-rows) — one
// definition of the shape for both readers of that ruling.
const APPOINTMENT_TOGGLES = Object.freeze(Object.keys(SECONDARY_PROFILE_APPOINTMENT_TEXTS_OFF));
const PROPERTY_PREF_COLUMNS = Object.freeze([...APPOINTMENT_TOGGLES, 'appointment_notify_primary']);
// Ruling R1: relationships whose appointment texts start OFF (the same ruling
// for saved properties). Vocabulary: constants/property-relationships.js.
const TRACK_TEXT_TOGGLE = Object.freeze({ en_route: 'tech_en_route', arrived: 'tech_arrived' });
const trackTextOf = (column) => Object.keys(TRACK_TEXT_TOGGLE).find((kind) => TRACK_TEXT_TOGGLE[kind] === column) || null;
const QUIET_RELATIONSHIPS = Object.freeze(['rental_owned', 'managed_for_client']);
for (const rel of QUIET_RELATIONSHIPS) {
  if (!PROPERTY_RELATIONSHIPS.includes(rel)) throw new Error(`property-notification-prefs: unknown relationship "${rel}"`);
}

function propertyTextsEnforced() {
  return appPropertyScopeEnabled() && gateEnvValue('GATE_APP_PROPERTY_TEXTS');
}

function isQuietRelationship(relationship) {
  return QUIET_RELATIONSHIPS.includes(String(relationship || ''));
}

// The ruling-R1 default for every column, from the CUSTOMER row (a missing
// row = the table defaults, every toggle on).
function defaultPropertyToggles(property, customerPrefs = {}) {
  const out = {};
  if (isQuietRelationship(property?.relationship)) {
    Object.assign(out, SECONDARY_PROFILE_APPOINTMENT_TEXTS_OFF);
  } else {
    for (const col of APPOINTMENT_TOGGLES) out[col] = customerPrefs?.[col] !== false;
  }
  out.appointment_notify_primary = customerPrefs?.appointment_notify_primary !== false;
  return out;
}

// A chosen toggle (non-null on the property row) wins; NULL = the default.
function effectivePropertyToggles(property, row, customerPrefs = {}) {
  const defaults = defaultPropertyToggles(property, customerPrefs);
  const out = {};
  for (const col of PROPERTY_PREF_COLUMNS) {
    out[col] = row && typeof row[col] === 'boolean' ? row[col] : defaults[col];
  }
  return out;
}

// The customer row's answer for the same columns, for the shadow comparison.
function customerToggles(customerPrefs = {}) {
  const out = {};
  for (const col of PROPERTY_PREF_COLUMNS) out[col] = customerPrefs?.[col] !== false;
  return out;
}

// The NON-primary saved property a visit is stamped with, when it belongs to
// this customer and is active. null = unstamped, primary, foreign, retired,
// or no such visit — every one of those keeps the customer row.
async function visitProperty(customerId, scheduledServiceId, knex = db) {
  if (!customerId || !scheduledServiceId) return null;
  const visit = await knex('scheduled_services')
    .where({ id: scheduledServiceId, customer_id: customerId })
    .first('property_id');
  if (!visit || !visit.property_id) return null;
  const property = await knex('customer_properties')
    .where({ id: visit.property_id, customer_id: customerId })
    .first('id', 'customer_id', 'is_primary', 'active', 'relationship', 'label', 'address_line1', 'city');
  return qualifyingProperty(property);
}

// The property a visit's texts follow: active and NOT the primary one. Anything else keeps the customer row.
function qualifyingProperty(property) {
  if (!property || property.active === false || property.is_primary === true) return null;
  return property;
}

// The customer's prefs row with the property's five appointment toggles (and notify-primary) laid over it: THE overlay both
// the senders (resolveAppointmentPrefs, enforced) and the office's bulk reminder answer (loadVisitProperties) apply. Pure.
function overlayPropertyPrefs(property, row, customerPrefs) {
  return { ...(customerPrefs || {}), ...effectivePropertyToggles(property, row, customerPrefs || {}) };
}

/**
 * READ-ONLY bulk twin of visitProperty + propertyPrefsRow for many visits: Map<visit id, { property, row }> for the visits
 * stamped with an active NON-primary saved property of their own customer (same filter as visitProperty), `row` being the
 * property's property_notification_prefs row or undefined. TWO reads however many visits (customer_properties, then the prefs
 * rows), none when no visit is stamped. Writes nothing (no decision log). `visits`: [{ id, customer_id, property_id }].
 * Throws on a failed read.
 */
async function loadVisitProperties(conn, visits) {
  const out = new Map();
  const stamped = (visits || []).filter((v) => v && v.id != null && v.customer_id && v.property_id);
  if (!stamped.length) return out;
  const propertyIds = [...new Set(stamped.map((v) => String(v.property_id)))];
  const properties = await conn('customer_properties').whereIn('id', propertyIds)
    .select('id', 'customer_id', 'is_primary', 'active', 'relationship', 'label', 'address_line1', 'city');
  const propertyOf = new Map(properties.map((p) => [String(p.id), p]));
  const live = stamped.filter((v) => {
    const property = propertyOf.get(String(v.property_id));
    return property && String(property.customer_id) === String(v.customer_id) && qualifyingProperty(property);
  });
  if (!live.length) return out;
  const rows = await conn('property_notification_prefs').whereIn('property_id', [...new Set(live.map((v) => String(v.property_id)))])
    .select('property_id', ...PROPERTY_PREF_COLUMNS);
  const rowOf = new Map(rows.map((r) => [String(r.property_id), r]));
  for (const v of live) out.set(v.id, { property: propertyOf.get(String(v.property_id)), row: rowOf.get(String(v.property_id)) });
  return out;
}

async function propertyPrefsRow(propertyId, knex = db) {
  return knex('property_notification_prefs').where({ property_id: propertyId }).first(...PROPERTY_PREF_COLUMNS);
}

// The ruling-R5 shadow row: one per (property, visit, seam), only while the
// comparison has a reader (shadow mode) and only where the two rules CAN
// disagree — an inheriting house with no chosen toggle agrees by
// construction and would only inflate the review counts. Always written on
// the ROOT handle (never a caller's transaction: a failed best-effort insert
// on a handoff trx would abort it) and best-effort — it never decides a send.
// Retention: the scheduler prunes rows older than 90 days.
async function recordDecision({ customerId, property, scheduledServiceId, source, customer, effective, row, enforced }) {
  const agreed = PROPERTY_PREF_COLUMNS.every((col) => customer[col] === effective[col]);
  if (enforced || (!row && !isQuietRelationship(property.relationship))) return agreed;
  try {
    await db('property_text_decisions')
      .insert({
        customer_id: customerId,
        property_id: property.id,
        scheduled_service_id: scheduledServiceId,
        source: String(source || 'unknown').slice(0, 40),
        relationship: property.relationship || null,
        customer_decisions: JSON.stringify(customer),
        property_decisions: JSON.stringify(effective),
        agreed,
        enforced,
      })
      // One row per key, LATEST decision kept: a toggle or relationship changed
      // after the first resolution must show in the pre-flip review.
      .onConflict(['property_id', 'scheduled_service_id', 'source'])
      .merge({
        relationship: property.relationship || null,
        customer_decisions: JSON.stringify(customer),
        property_decisions: JSON.stringify(effective),
        agreed,
        enforced,
        // The review query and the 90-day prune key on created_at: a
        // refreshed decision must be visible to the pre-flip review and
        // must not age out under its first observation.
        created_at: db.fn.now(),
      });
  } catch (err) {
    logger.warn(`[property-texts] shadow log write failed for property ${property.id}: ${err.message}`);
  }
  return agreed;
}

/**
 * The visit's toggles with the on-the-way (`en_route`) or arrived (`arrived`) one switched on when this home,
 * quiet only by default, is the one that speaks for its run of homes (first-stop-run.js); else `toggles` itself.
 * `run_lent` marks the answer: people named for the visit alone keep the home's own rules (twilio.js). Read only.
 */
async function withRunText({ customerId, scheduledServiceId, trackText, row, customerPrefs, toggles }, knex = db) {
  const column = TRACK_TEXT_TOGGLE[trackText];
  if (!column || toggles[column] !== false || row?.[column] === false || customerPrefs?.[column] !== true) return toggles;
  try {
    const speaks = await require('./first-stop-run').runSpeaksForQuietHome(knex, scheduledServiceId, trackText);
    return speaks ? { ...toggles, [column]: true, run_lent: true } : toggles;
  } catch (err) {
    if (knex.isTransaction) throw err;
    logger.error(`[property-texts] run of homes unreadable for customer ${customerId} visit ${scheduledServiceId} (home stays quiet): ${err.message}`);
    return toggles;
  }
}

const REMINDER_TOGGLE = Object.freeze({ '72h': 'service_reminder_72h', '24h': 'service_reminder_24h' });

// The toggles with one reminder switched on for a home that is quiet only by default and speaks for its day. Pure.
function withLentReminder(toggles, { lend, row, customerPrefs }) {
  const column = REMINDER_TOGGLE[lend];
  if (!column || toggles[column] !== false || row?.[column] === false || customerPrefs?.[column] === false) return toggles;
  return require('../config/feature-gates').dayReminderFirstStopLive?.() ? { ...toggles, [column]: true } : toggles;
}

/**
 * Resolve the appointment toggles that apply to ONE visit.
 *
 * @param {object} args
 * @param {string} args.customerId
 * @param {string|null} args.scheduledServiceId — the visit; null = customer row
 * @param {object|null} args.prefs — the customer's notification_prefs row
 *   (null/undefined = no row: table defaults)
 * @param {string} args.source — the sender seam, for the shadow log
 * @param {'en_route'|'arrived'|null} args.trackText — set when the answer is for that tracker text (withRunText)
 * @param {'72h'|'24h'|null} args.lend — set only by the sender of a day's one reminder (withLentReminder)
 * @returns {{ prefs: object, property: object|null, propertyDecided: boolean,
 *   propertyToggles: object|null }} `prefs` is the row to READ toggles from:
 *   the customer row (unchanged object) or, under enforcement for a non-
 *   primary saved property, a copy with the six columns overlaid.
 */
async function resolveAppointmentPrefs({ customerId, scheduledServiceId = null, prefs = null, source = 'unknown', trackText, lend }, knex = db) {
  const unchanged = { prefs, property: null, propertyDecided: false, propertyToggles: null };
  if (!appPropertyScopeEnabled() || !scheduledServiceId || !customerId) return unchanged;
  const enforced = propertyTextsEnforced();
  let property;
  let row;
  try {
    property = await visitProperty(customerId, scheduledServiceId, knex);
    if (!property) return unchanged;
    row = await propertyPrefsRow(property.id, knex);
  } catch (err) {
    // A caller's transaction must never be left aborted behind a swallowed
    // read (the consent validator's handoff lock) — rethrow on a trx.
    if (enforced || knex.isTransaction) throw err;
    logger.warn(`[property-texts] property lookup failed for visit ${scheduledServiceId} (shadow mode, customer row kept): ${err.message}`);
    return unchanged;
  }
  const customer = customerToggles(prefs || {});
  const effective = effectivePropertyToggles(property, row, prefs || {});
  await recordDecision({ customerId, property, scheduledServiceId, source, customer, effective, row, enforced });
  if (!enforced) return { ...unchanged, property, propertyToggles: effective };
  const toggles = await withRunText({ customerId, scheduledServiceId, trackText, row, customerPrefs: prefs, toggles: overlayPropertyPrefs(property, row, prefs) }, knex);
  return { prefs: withLentReminder(toggles, { lend, row, customerPrefs: prefs }), property, propertyDecided: true, propertyToggles: effective };
}

// Convenience for the senders that hold a prefs row and a visit id: the row
// to read toggles from. Same failure posture as resolveAppointmentPrefs.
async function prefsForVisit(prefs, customerId, scheduledServiceId, source, knex = db, { trackText = null, lend = null } = {}) {
  const resolved = await resolveAppointmentPrefs({ customerId, scheduledServiceId, prefs, source, trackText, lend }, knex);
  return resolved.prefs;
}

// The PRIMARY property never has a row: a house promoted to primary drops
// its per-property toggles (its texts follow the customer row from now on),
// so a later demotion starts from the ruling-R1 default, not a stale row.
// Callers pass their transaction.
async function clearPrimaryPropertyPrefs(propertyId, knex = db) {
  if (!propertyId) return 0;
  return knex('property_notification_prefs').where({ property_id: propertyId }).del();
}

// A property row moved to another customer (profile merge) keeps its toggles
// under the new owner — the denormalized customer_id must follow, or the
// loser's CASCADE deletes them.
async function repointPropertyPrefs(propertyId, customerId, knex = db) {
  if (!propertyId || !customerId) return 0;
  return knex('property_notification_prefs').where({ property_id: propertyId }).update({ customer_id: customerId, updated_at: knex.fn.now() });
}

module.exports = {
  clearPrimaryPropertyPrefs,
  repointPropertyPrefs,
  APPOINTMENT_TOGGLES,
  PROPERTY_PREF_COLUMNS,
  QUIET_RELATIONSHIPS,
  propertyTextsEnforced,
  isQuietRelationship,
  defaultPropertyToggles,
  effectivePropertyToggles,
  customerToggles,
  visitProperty,
  propertyPrefsRow,
  resolveAppointmentPrefs,
  prefsForVisit,
  withRunText,
  trackTextOf,
  TRACK_TEXT_TOGGLE,
  overlayPropertyPrefs,
  loadVisitProperties,
  qualifyingProperty,
};
