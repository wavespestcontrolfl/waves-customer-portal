/**
 * Places and trouble areas of the lawn Fast Complete sheet (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09).
 *
 * Three parts, all behind the one gate (lawnTroubleAreasLive, which also needs the spot rules and the v13
 * program), all for the technician sheet and the office: nothing here reaches a customer text, a report
 * or a public payload.
 *
 *   1. A PLACE on every spot-treatment row: one of a closed list (PLACES). The lawn has no named zone model
 *      (the treatment-zone map holds drawn outlines, the photo shots hold three views), so the list is fixed.
 *      The place rides the /complete product row as `areaPlaces` (a list: one spray that went on the Front and the Back is ONE application
 *      at both places; an older client's single `areaPlace` reads as a list of one), is stored on the product record
 *      (service_products.treated_places) and on the application ledger row (treated_places), with the first place also in treated_place.
 *   2. A per-property store of TROUBLE AREAS (lawn_trouble_areas): one row per (property, place, type).
 *      The completion writes it from the spot rows that carry a place (the first writer wins, a later visit
 *      moves last seen / last treated and reactivates a cleared area). The context reads it for a compact
 *      "Known trouble areas" line and the default place of a matching row; a technician can clear one.
 *   3. The yearly LIMITS per place: the v13 caps (count 2, the Arena 56-day interval, the Arena yearly
 *      amount) are judged per (property, place) for spot rows with a place (application-limits
 *      checkLimits opts.place). A ledger row with no place on record counts at EVERY place. This module
 *      reads the plan's own limit reader once per place, so the sheet warns instantly; /complete refuses
 *      no limit (owner 2026-10-30), the closeout audit judges the recorded row at its place and tells the office.
 *
 * No limit value is added or changed here. A limit read that fails is the existing "unknown": the sheet
 * and the completion keep their old behavior (record, flag the office); it is never read as "allowed".
 */
const db = require('../models/db');
const logger = require('./logger');
const { etCalendarDayOf } = require('../utils/datetime-et');

const PLACES = Object.freeze([
  Object.freeze({ id: 'front', label: 'Front' }),
  Object.freeze({ id: 'back', label: 'Back' }),
  Object.freeze({ id: 'left_side', label: 'Left side' }),
  Object.freeze({ id: 'right_side', label: 'Right side' }),
]);
const PLACE_IDS = Object.freeze(PLACES.map((place) => place.id));
const PLACE_LABELS = Object.freeze(Object.fromEntries(PLACES.map((place) => [place.id, place.label])));

const TYPES = Object.freeze([
  Object.freeze({ id: 'weeds', label: 'Weeds' }),
  Object.freeze({ id: 'fungus', label: 'Fungus' }),
  Object.freeze({ id: 'take_all', label: 'Take-all' }),
  Object.freeze({ id: 'chinch', label: 'Chinch bugs' }),
  Object.freeze({ id: 'other_insect', label: 'Insects' }),
  Object.freeze({ id: 'dry_spot', label: 'Dry spot' }),
]);
const TYPE_IDS = Object.freeze(TYPES.map((type) => type.id));
const TYPE_LABELS = Object.freeze(Object.fromEntries(TYPES.map((type) => [type.id, type.label])));
const SOURCES = Object.freeze(['tech_tap', 'guide_card']);


const isPlace = (value) => typeof value === 'string' && PLACE_IDS.includes(value);
const placeLabel = (id) => PLACE_LABELS[id] || id;

// The places of a stored row (a service_products row or a ledger row): treated_places, else the one treated_place of a row that a
// server running the code before treated_places wrote (a deploy overlap). [] = no place on record: the row counts at EVERY place.
function placesOfRecord(row) {
  const list = Array.isArray(row?.treated_places) && row.treated_places.length ? row.treated_places : [row?.treated_place];
  return [...new Set(list.filter(isPlace))];
}

// The same in SQL, for a table or alias (a plain identifier): NULL = no place on record. The one expression every per-place reader uses.
const placesSql = (table = null) => {
  const prefix = table ? `${table}.` : '';
  return `COALESCE(${prefix}treated_places, CASE WHEN ${prefix}treated_place IS NULL THEN NULL ELSE ARRAY[${prefix}treated_place::varchar] END)`;
};
const PLACES_OF_ROW = placesSql();

// The places a /complete product row names, trimmed and de-duplicated, in the order sent: `areaPlaces` (a list), else the single
// `areaPlace` of an older client as a list of one. Entries are NOT checked against the closed list here (placeRefusal does).
function placesOfInput(input) {
  const list = Array.isArray(input?.areaPlaces) && input.areaPlaces.length ? input.areaPlaces : [input?.areaPlace];
  return [...new Set(list.map((value) => (value == null ? '' : String(value).trim())).filter(Boolean))];
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const live = () => require('../config/feature-gates').lawnTroubleAreasLive();

// The property the places work on for a visit: the visit's own link, else what the property-area flow resolves from the visit's address
// or the customer's sole property (property-service-areas resolveVisitPropertyId: the one shared resolver). null = the gate is off or the
// property cannot be resolved: the places are OFF for that visit (no place asked, none stored or judged), as if the gate were off.
// A visit that has its own property_id uses it as is (that is the resolver's first evidence); only the nullable case reads. Read once per svc.
// `strict` (a reader that stores its answer): a resolution that FAILS rejects, so the caller does not read an outage as "no property".
const resolved = new WeakMap();
async function propertyOf(knex, svc, { strict = false } = {}) {
  if (!live() || !svc) return null;
  if (svc.property_id) return svc.property_id;
  if (!svc.customer_id) return null;
  if (strict) return require('./property-service-areas').resolveVisitPropertyId(svc, knex);
  if (!resolved.has(svc)) {
    resolved.set(svc, require('./property-service-areas').resolveVisitPropertyId(svc, knex).catch((err) => {
      logger.warn(`[lawn-trouble-areas] visit property unresolved for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
      return null;
    }));
  }
  return resolved.get(svc);
}

// The closed list as the context sends it (the sheet draws no place of its own).
const placeChoices = () => PLACES.map((place) => ({ id: place.id, label: place.label }));

// ── type of an area ─────────────────────────────────────────────────────────

const CATEGORY_TYPE = Object.freeze({ herbicide: 'weeds', fungicide: 'fungus', insecticide: 'other_insect' });
// The sheet's own word for what a row was opened for (the guide card or entry), when the catalog category alone
// cannot say it (Arena is an insecticide, the chinch tap says chinch).
const sourceOf = (value) => (value === 'guide_card' ? 'guide_card' : 'tech_tap');

/**
 * The trouble-area type a spot row stands for, or null (a product that is not a treatment of one: an adjuvant
 * alone, a fertilizer). The sheet's `troubleType` hint wins when it is on the closed list; else the catalog
 * category decides. Pure.
 */
function troubleTypeFor({ category, hint = null, takeAll = false, chinch = false, chinchOnly = false }) {
  const byCategory = CATEGORY_TYPE[String(category || '').trim().toLowerCase()] || null;
  // The server's own staged sets decide the special products, whatever the sheet said: a take-all row is always take_all, and the chinch
  // ladder's chinch-only first rung is always chinch. The shared later rung (Talak is also the caterpillar product) is chinch only when
  // the sheet says so AND the server confirms it is a rung of the ladder. The hint is never trusted to CREATE take_all or chinch.
  if (takeAll) return 'take_all';
  if (chinchOnly) return 'chinch';
  if ((hint === 'take_all') || (hint === 'chinch' && !chinch)) return byCategory;
  if (TYPE_IDS.includes(hint)) return hint;
  return byCategory;
}

// ── the store ───────────────────────────────────────────────────────────────

const dayOf = (value) => (value ? etCalendarDayOf(value) : null);

/**
 * The property's ACTIVE trouble areas, newest treatment first, as the context shows them:
 * `{ id, place, placeLabel, type, typeLabel, lastTreatedOn }`. A read failure throws (the caller records it
 * and sends an empty line; nothing is invented).
 */
async function loadActive(knex, propertyId) {
  if (!propertyId || !UUID_RE.test(String(propertyId))) return [];
  const rows = await knex('lawn_trouble_areas')
    .where({ property_id: propertyId, status: 'active' })
    .orderByRaw('last_treated_on DESC NULLS LAST, created_at DESC')
    .select('id', 'place', 'type', 'last_treated_on', 'last_seen_on');
  return rows.map(areaView);
}

const areaView = (row) => ({
  id: row.id,
  place: row.place,
  placeLabel: placeLabel(row.place),
  type: row.type,
  typeLabel: TYPE_LABELS[row.type] || row.type,
  lastTreatedOn: dayOf(row.last_treated_on || row.last_seen_on),
});

/**
 * The property's trouble areas AS THEY STOOD on a day (`asOf`, YYYY-MM-DD, a visit's scheduled day), in loadActive's shape. The table keeps
 * no status history: a row holds only its CURRENT status, and a reactivation erases cleared_at and cleared_by, so what it can prove about a
 * past day is limited. The read therefore fails closed. An area counts for `asOf` only when
 *   - it existed: first_seen_on <= asOf; and
 *   - nothing has happened to it after that day: last_seen_on <= asOf and last_treated_on <= asOf (a later treatment is what reactivates a
 *     cleared area, and the lost history could hide a clear and reactivate around the visit, so an area with later activity is not shown to
 *     have been active on that day); and
 *   - it was active then: its status is active now, or it was cleared AFTER that day (cleared_at, ET day, later than asOf; cleared on or
 *     before the day is not active on it).
 * So an area cleared after a visit still counts for that visit, and one reactivated later does not retroactively qualify for an earlier one.
 * The cost is deliberate: an area treated again after a past visit no longer reads as active on that earlier day. Without `asOf` this is
 * loadActive (the current state). A read failure throws.
 */
async function loadActiveAsOf(knex, propertyId, asOf) {
  if (!asOf) return module.exports.loadActive(knex, propertyId);
  if (!propertyId || !UUID_RE.test(String(propertyId))) return [];
  const rows = await knex('lawn_trouble_areas')
    .where({ property_id: propertyId })
    .where('first_seen_on', '<=', asOf)
    .where('last_seen_on', '<=', asOf)
    .where((q) => q.whereNull('last_treated_on').orWhere('last_treated_on', '<=', asOf))
    .where((q) => q.where('status', 'active').orWhere((cleared) => cleared.where('status', 'cleared')
      .whereRaw("(cleared_at AT TIME ZONE 'America/New_York')::date > ?::date", [asOf])))
    .orderByRaw('last_treated_on DESC NULLS LAST, created_at DESC')
    .select('id', 'place', 'type', 'last_treated_on', 'last_seen_on');
  return rows.map(areaView);
}

// ── large patch evidence ────────────────────────────────────────────────────

// An area of type 'fungus' stands for ANY fungicide spot treatment (large patch, gray leaf spot, Pythium, dollar spot, fairy ring, rust):
// the store records no disease. The disease is on the APPLICATION: the sheet's target (service_products.targets, written by the
// completion into the ledger as property_application_history.target_pest, GATE_LAWN_SPOT_TARGET) names it. A rule that must be sure the
// area is a large patch (the November nitrogen cut, the December potassium bag) asks for the target to read large patch, brown patch or
// Rhizoctonia (the same disease; lawn-visit-customer-copy and the diagnostic read all three as one).
const LARGE_PATCH_TARGET = /\b(large[\s_-]*patch|brown[\s_-]*patch|rhizoctonia)\b/i;
const isLargePatchTarget = (value) => LARGE_PATCH_TARGET.test(String(value || ''));

/**
 * The property's ACTIVE fungus areas that are known to be a LARGE PATCH, as loadActive shows them. The evidence is the newest
 * application day at the area's place (the ledger, fungicides, retractions left out), whatever it recorded: the area is a large patch only
 * when EVERY fungicide row of that day names large patch (several fungicides in one completion share the day and the timestamp, so a mix of
 * targets, or a blank one, is ambiguous and fails closed). An area with no application, whose newest application names no target (it
 * outranks an older large patch one: the disease is unknown again), or whose newest target is another disease (gray leaf spot, Pythium,
 * dollar spot, fairy ring, rust) is NOT returned: the answer fails closed when the disease is unknown.
 *
 * `asOf` (a YYYY-MM-DD day, the visit's scheduled day) dates the evidence: only applications on or before that day are read, so an
 * application recorded AFTER a visit never decides that visit (a later large patch row does not swap an older visit; a later
 * other-disease row does not hide the evidence that stood on the day). Without `asOf` every application counts (an undated read).
 * The AREA is dated the same way (loadActiveAsOf), so a visit sees the areas as they stood on its day. A read failure throws, like loadActive.
 */
async function loadActiveLargePatch(knex, propertyId, { asOf = null } = {}) {
  const areas = (await module.exports.loadActiveAsOf(knex, propertyId, asOf)).filter((area) => area.type === 'fungus');
  if (!areas.length) return [];
  const query = knex('property_application_history')
    .where({ property_id: propertyId })
    .whereNull('retracted_at')
    .whereRaw(`${PLACES_OF_ROW} && ?::varchar[]`, [[...new Set(areas.map((area) => area.place))]])
    .whereRaw("lower(category) = 'fungicide'");
  if (asOf) query.where('application_date', '<=', asOf);
  const rows = await query.orderByRaw('application_date DESC').select('treated_place', 'treated_places', 'target_pest', 'application_date');
  // The newest application DAY at a place decides, and it must be unambiguous: one completion can record several fungicides at one place on
  // the same day with the same timestamp, so there is no "newest row" among them. The area is a large patch only when EVERY fungicide row of
  // that day names large patch; a mix of targets (or a blank one) is ambiguous evidence and fails closed.
  const newestDay = new Map();
  const targets = new Map();
  for (const row of rows) {
    const day = dayOf(row.application_date);
    // One application on several places is evidence at each of them.
    for (const place of placesOfRecord(row)) {
      if (!newestDay.has(place)) { newestDay.set(place, day); targets.set(place, []); }
      if (day === newestDay.get(place)) targets.get(place).push(row.target_pest);
    }
  }
  return areas.filter((area) => {
    const list = targets.get(area.place);
    return !!list && list.length > 0 && list.every(isLargePatchTarget);
  });
}

/**
 * Does the property have a trouble area of this type that is ACTIVE, or that was cleared within the last `withinDays` days
 * (GATE_LAWN_CHINCH_TETRINO_RATE reads chinch)? A cleared area with no cleared_at counts from its last update. A read failure
 * throws; the caller decides what a failed read means.
 */
async function hasAreaOfType(knex, propertyId, type, { withinDays = 365 } = {}) {
  if (!propertyId || !UUID_RE.test(String(propertyId))) return false;
  const row = await knex('lawn_trouble_areas')
    .where({ property_id: propertyId, type })
    .where((q) => q.where('status', 'active').orWhere((cleared) => cleared.where('status', 'cleared')
      .whereRaw("COALESCE(cleared_at, updated_at) >= now() - (?::int * interval '1 day')", [Number(withinDays)])))
    .first('id');
  return !!row;
}

/**
 * Writes the store from a completion's spot rows. `rows` are `{ place, type, source }` (already validated:
 * a closed-list place and type), one entry per treated spot. The first writer wins per (property, place,
 * type) (first seen, source, first record); a later treatment moves last seen, last treated and the last
 * record and reactivates a cleared area (only when the treatment day is not before the day it was cleared: a backdated completion keeps it cleared). Idempotent, so a durable-completion resume or a retry writes no
 * second row. Runs inside the completion's transaction through `trx`; returns the number of areas written.
 */
async function recordFromCompletion(trx, { svc, record, rows }) {
  const propertyId = svc?.property_id || null;
  if (!propertyId || !record?.id || !Array.isArray(rows) || !rows.length) return 0;
  const day = dayOf(record.service_date) || dayOf(svc.scheduled_date);
  const unique = new Map();
  for (const row of rows) {
    if (!isPlace(row.place) || !TYPE_IDS.includes(row.type)) continue;
    const key = `${row.place}:${row.type}`;
    if (!unique.has(key)) unique.set(key, row);
  }
  for (const row of unique.values()) {
    await trx.raw(
      `INSERT INTO lawn_trouble_areas
         (customer_id, property_id, place, type, status, source, first_seen_on, last_seen_on, last_treated_on, first_service_record_id, last_service_record_id)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (property_id, place, type) DO UPDATE SET
         status = CASE WHEN lawn_trouble_areas.status = 'cleared' AND EXCLUDED.last_treated_on < (lawn_trouble_areas.cleared_at AT TIME ZONE 'America/New_York')::date
                       THEN 'cleared' ELSE 'active' END,
         cleared_at = CASE WHEN lawn_trouble_areas.status = 'cleared' AND EXCLUDED.last_treated_on < (lawn_trouble_areas.cleared_at AT TIME ZONE 'America/New_York')::date
                           THEN lawn_trouble_areas.cleared_at END,
         cleared_by_technician_id = CASE WHEN lawn_trouble_areas.status = 'cleared' AND EXCLUDED.last_treated_on < (lawn_trouble_areas.cleared_at AT TIME ZONE 'America/New_York')::date
                                         THEN lawn_trouble_areas.cleared_by_technician_id END,
         last_seen_on = GREATEST(lawn_trouble_areas.last_seen_on, EXCLUDED.last_seen_on),
         last_service_record_id = CASE
           WHEN lawn_trouble_areas.last_treated_on IS NULL OR EXCLUDED.last_treated_on >= lawn_trouble_areas.last_treated_on
           THEN EXCLUDED.last_service_record_id ELSE lawn_trouble_areas.last_service_record_id END,
         last_treated_on = GREATEST(COALESCE(lawn_trouble_areas.last_treated_on, EXCLUDED.last_treated_on), EXCLUDED.last_treated_on),
         updated_at = now()`,
      [svc.customer_id, propertyId, row.place, row.type, sourceOf(row.source), day, day, day, record.id, record.id],
    );
  }
  return unique.size;
}

/**
 * Clears one ACTIVE trouble area of the visit's property (a technician's one tap and confirm). The property
 * scope is part of the update, so an id from another lawn clears nothing. Returns the cleared area, or null.
 */
async function clearArea(knex, { areaId, propertyId, technicianId = null }) {
  if (!propertyId || !UUID_RE.test(String(areaId || ''))) return null;
  const [row] = await knex('lawn_trouble_areas')
    .where({ id: areaId, property_id: propertyId, status: 'active' })
    .update({
      status: 'cleared',
      cleared_at: knex.fn.now(),
      cleared_by_technician_id: technicianId && UUID_RE.test(String(technicianId)) ? technicianId : null,
      updated_at: knex.fn.now(),
    })
    .returning(['id', 'place', 'type']);
  return row || null;
}

// ── the product record ──────────────────────────────────────────────────────

/**
 * The area rows a completion writes to the store: the spot rows (by the method the completion resolved) that carry
 * a closed-list place and resolve to a type. `requestRows` are the /complete product rows (the sheet's hints);
 * `inserted` the service_products rows just written (treated_place, product_id, application_method) and `catalog`
 * a Map of catalog rows by product id.
 */
function areaRowsOf({ requestRows, inserted, catalog, confirmed = null, readFailed = false }) {
  const out = [];
  for (const row of placedSpotRows({ requestRows, inserted, catalog })) {
    // A staged-set read that failed leaves a row that could be a take-all or chinch row unclassified: its area is not stored (the
    // application itself is). A wrong generic area, or one that skips the mapped-place rule, is worse than none.
    if (readFailed && needsSets(row)) {
      logger.warn(`[lawn-trouble-areas] staged sets unavailable: no area stored for product ${row.id}`);
      continue;
    }
    const type = troubleTypeFor({
      category: row.category, hint: row.request.troubleType, takeAll: !!confirmed?.takeAll?.has(row.id), chinch: !!confirmed?.chinch?.has(row.id), chinchOnly: !!confirmed?.chinchOnly?.has(row.id),
    });
    // One spray on several places is one area per place.
    if (type) for (const place of row.places) out.push({ place, type, source: row.request.troubleSource });
  }
  return out;
}

// The product rows a completion recorded as SPOT treatments at closed-list places: `{ id, places, request, category }` (the lower-case
// product id, the stored places, the sheet's own row for it and the catalog category).
function placedSpotRows({ requestRows, inserted, catalog }) {
  const byProduct = new Map((requestRows || []).filter((row) => row?.productId).map((row) => [String(row.productId).toLowerCase(), row]));
  return (inserted || []).filter((sp) => placesOfRecord(sp).length && sp.application_method === 'spot_treatment').map((sp) => {
    const id = String(sp.product_id || '').toLowerCase();
    return { id, places: placesOfRecord(sp), request: byProduct.get(id) || {}, category: catalog?.get?.(id)?.category || sp.product_category };
  });
}

// Whether a row's product could be a take-all fungicide or a chinch rung (so the server's staged sets are needed to classify it): a
// fungicide or an insecticide, or a row the sheet tagged so.
const needsSets = ({ category, request }) => ['fungicide', 'insecticide'].includes(String(category || '').trim().toLowerCase())
  || request.troubleType === 'take_all' || request.troubleType === 'chinch';

// The places a completion stores for a product row: only a spot row, only closed-list places (de-duplicated, in the order sent).
const storedPlaces = (applicationMethod, input) => (applicationMethod === 'spot_treatment' ? placesOfInput(input).filter(isPlace) : []);

/**
 * The place columns of a product record being inserted: `{ treated_place, treated_places }` for a spot row that carries closed-list
 * places while the gate is live and the columns exist, else `{}` (the insert is then the same statement as before the gate).
 * treated_place holds the FIRST place, so a reader of the single column keeps working. `cols` is the table's columnInfo, `input` the
 * /complete product row.
 */
function placeFields({ cols, applicationMethod, input, enabled = true }) {
  const places = live() && enabled && cols?.treated_place ? storedPlaces(applicationMethod, input) : [];
  if (!places.length) return {};
  return { treated_place: places[0], ...(cols.treated_places ? { treated_places: places } : {}) };
}

// The place columns of a ledger row from its product record: the record's own, else `{}`.
function ledgerPlace(serviceProduct) {
  const places = placesOfRecord(serviceProduct);
  if (!places.length) return {};
  return { treated_place: places[0], treated_places: places };
}

const CLEAN_VISITS_TO_AUTO_EXPIRE = 2;

function isRegularLawnVisit(svc) {
  if (!svc || svc.is_callback === true) return false;
  const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
  if (!isLawnTreatmentServiceType(svc.service_type)) return false;
  return !/\b(re-?service|callback)\b/i.test(String(svc.service_type || ''));
}

function cleanDaysForPlace(priorVisits, spotsByRecord, place, anchorDay, visitDay) {
  let effectiveAnchor = anchorDay;
  for (const visit of priorVisits) {
    if (!visit.day || visit.day <= anchorDay || visit.day >= visitDay) continue;
    const spots = spotsByRecord.get(String(visit.id));
    if (spots && (spots.hasUnplaced || spots.places.has(place)) && visit.day > effectiveAnchor) {
      effectiveAnchor = visit.day;
    }
  }
  const days = new Set();
  for (const visit of priorVisits) {
    if (visit.day && visit.day > effectiveAnchor && visit.day < visitDay) days.add(visit.day);
  }
  return [...days];
}

function expiredAreaIds(candidates, priorVisits, spotsByRecord, visitDay) {
  const ids = [];
  for (const area of candidates) {
    const anchorDay = dayOf(area.last_treated_on) || dayOf(area.last_seen_on) || dayOf(area.first_seen_on);
    if (!anchorDay || anchorDay >= visitDay) continue;
    const cleanVisitsAfter = cleanDaysForPlace(priorVisits, spotsByRecord, area.place, anchorDay, visitDay).length + 1;
    if (cleanVisitsAfter >= CLEAN_VISITS_TO_AUTO_EXPIRE) ids.push(area.id);
  }
  return ids;
}

async function isSoleCustomerProperty(trx, customerId, propertyId) {
  if (!customerId) return false;
  try {
    const homes = await trx('customer_properties').where({ customer_id: customerId, active: true }).select('id');
    return homes.length === 1 && String(homes[0].id) === String(propertyId);
  } catch {
    return false;
  }
}

async function loadPriorSpotEvidence(trx, recordIds) {
  const byRecord = new Map();
  if (!recordIds.length) return byRecord;
  try {
    const spotRows = await trx('service_products')
      .whereIn('service_record_id', recordIds)
      .where('application_method', 'spot_treatment')
      .select('service_record_id', 'treated_place', 'treated_places');
    for (const row of spotRows) {
      const key = String(row.service_record_id);
      if (!byRecord.has(key)) byRecord.set(key, { hasUnplaced: false, places: new Set() });
      const entry = byRecord.get(key);
      const places = placesOfRecord(row);
      if (!places.length) entry.hasUnplaced = true;
      else places.forEach((p) => entry.places.add(p));
    }
  } catch {
    // Minimal mocks without service_products table fall back to empty spot map.
  }
  return byRecord;
}

/**
 * Auto-expires active trouble areas for a property after 2 consecutive completed regular
 * lawn visits with no treatment on that (place, type). Runs inside recordStore's savepoint;
 * never touches customer reports, invoices, or inventory.
 */
async function autoExpireCleanAreas(trx, { svc, record, propertyId, treatedRows = [] }) {
  const visitDay = record?.id && record.status === 'completed' && isRegularLawnVisit(svc)
    ? (dayOf(record.service_date) || dayOf(svc.scheduled_date))
    : null;
  if (!propertyId || !visitDay) return 0;
  const active = await trx('lawn_trouble_areas')
    .where({ property_id: propertyId, status: 'active' })
    .select('id', 'place', 'type', 'first_seen_on', 'last_seen_on', 'last_treated_on');
  const treatedKeys = new Set((treatedRows || []).map((r) => `${r.place}:${r.type}`));
  const candidates = active.filter((area) => !treatedKeys.has(`${area.place}:${area.type}`));
  if (!candidates.length) return 0;
  const soleProperty = await isSoleCustomerProperty(trx, svc.customer_id, propertyId);
  const priorLawnRows = await trx('service_records as sr')
    .join('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where((q) => {
      q.where('ss.property_id', propertyId);
      if (soleProperty && svc.customer_id) q.orWhere((u) => u.whereNull('ss.property_id').where('sr.customer_id', svc.customer_id));
    })
    .where('sr.status', 'completed')
    .where('sr.id', '<>', record.id)
    .where('sr.service_date', '<=', visitDay)
    .whereRaw('COALESCE(ss.is_callback, false) = false')
    .select('sr.id', 'sr.service_date', 'ss.service_type', 'ss.is_callback');
  const priorVisits = priorLawnRows
    .filter((row) => isRegularLawnVisit(row))
    .map((row) => ({ id: row.id, day: dayOf(row.service_date) }))
    .filter((v) => v.day);
  const spotsByRecord = await loadPriorSpotEvidence(trx, priorVisits.map((v) => v.id).filter(Boolean));
  const toExpireIds = expiredAreaIds(candidates, priorVisits, spotsByRecord, visitDay);
  if (!toExpireIds.length) return 0;
  await trx('lawn_trouble_areas')
    .whereIn('id', toExpireIds)
    .where({ property_id: propertyId, status: 'active' })
    .update({ status: 'cleared', cleared_at: trx.fn.now(), updated_at: trx.fn.now() });
  return toExpireIds.length;
}

function shouldSkipAutoExpire({ needs, confirmed, inserted }) {
  if (needs && !confirmed) return true;
  return Array.isArray(inserted) && inserted.some((sp) => sp.application_method === 'spot_treatment' && !sp.treated_place);
}

/**
 * The completion's store write (inside its transaction, after the ledger): the spot rows that carry a place become trouble areas,
 * and untouched active spots auto-expire after 2 consecutive clean regular lawn visits.
 * Secondary to the completion: nothing happens while the gate is off, and a failed write is logged and never
 * fails the visit (savepointScope keeps the transaction usable).
 */
async function recordStore(trx, { svc, record, products, inserted, catalog, confirm = null, resuming = false }) {
  const hasPlaced = Array.isArray(inserted) && inserted.some((sp) => sp.treated_place);
  if (resuming || !live() || (!hasPlaced && !isRegularLawnVisit(svc))) return;
  const { savepointScope } = require('../utils/savepoint-read');
  try {
    // The server's staged sets (take-all rows, chinch rungs) classify the special products whatever the sheet said. They are read once, and
    // only when a placed row could need them; a read that fails stores nothing for such a row (areaRowsOf). The read runs on its own
    // connection (a pure read of the plan, never on the completion's transaction).
    const needs = hasPlaced && placedSpotRows({ requestRows: products, inserted, catalog }).some(needsSets);
    const confirmed = needs && confirm ? await confirm().catch(() => null) : null;
    const skipExpire = shouldSkipAutoExpire({ needs, confirmed, inserted });
    // EVERY read and write this store makes on the completion's transaction sits in ONE savepoint: a statement that fails (a missing table,
    // a lock) aborts only the savepoint, the store is skipped, and the completion's other writes still commit.
    await savepointScope(trx, async (k) => {
      // The places are off for a visit whose property cannot be resolved (the same property the context and the preflight used; resolved
      // once per visit, so this is the cached answer).
      const propertyId = await propertyOf(k, svc);
      if (!propertyId) return;
      let rows = [];
      if (hasPlaced) {
        rows = areaRowsOf({ requestRows: products, inserted, catalog, confirmed, readFailed: needs && !confirmed });
        // A take-all row from the guide CARD maps nothing new (the preflight holds it to a mapped place): never store one at an unmapped place.
        if (rows.some((row) => row.type === 'take_all' && row.source === 'guide_card')) {
          const mapped = new Set((await loadActive(k, propertyId)).filter((area) => area.type === 'take_all').map((area) => area.place));
          rows = rows.filter((row) => !(row.type === 'take_all' && row.source === 'guide_card' && !mapped.has(row.place)));
        }
        await module.exports.recordFromCompletion(k, { svc: { ...svc, property_id: propertyId }, record, rows });
      }
      if (!skipExpire) await autoExpireCleanAreas(k, { svc, record, propertyId, treatedRows: rows });
    });
  } catch (err) {
    logger.warn(`[dispatch] trouble-area store write failed (non-blocking) for ${svc.id}: ${err?.code || 'Error'}`);
  }
}

// ── the limits, per place ───────────────────────────────────────────────────

/**
 * The plan's own limit reader (v13VisitLimits) for some products at each place: `{ wide, byPlace }`, where `wide`
 * is the per-lawn read (a Map of product id -> hard blocks, as the plan reads it) and `byPlace[place]` the same
 * map judged at that place. A product blocked nowhere lawn-wide cannot be blocked at a place (the history at a
 * place is a part of the lawn's), so only the products blocked lawn-wide are read again, once per place. A read
 * that fails comes back as a block with no limit type, exactly as in the plan (fail closed, per product).
 * `products` are `{ id, name }`; `rows` the staged v13 protocol rows.
 */
async function cappedByPlace({ knex, svc, products, rows }) {
  const engine = require('./waveguard-plan-engine');
  const lines = (list) => list.map((product) => ({ selected: true, product }));
  const list = [...new Map((products || []).filter((p) => p?.id).map((p) => [String(p.id), p])).values()];
  const wide = (await engine.v13VisitLimits(knex, svc, lines(list), rows, {})).capped;
  const blocked = list.filter((product) => wide.has(String(product.id)));
  const byPlace = {};
  for (const place of PLACE_IDS) {
    byPlace[place] = blocked.length
      ? (await engine.v13VisitLimits(knex, svc, lines(blocked), rows, {}, { place })).capped
      : wide;
  }
  return { wide, byPlace };
}

/**
 * The context's `blocked` map: `{ [productId]: { [place]: message } }` for the products a TYPED limit closes at a
 * place (only those the lawn-wide read blocked can be), from a cappedByPlace result. A typeless block (an unreadable
 * limit) is not listed: the sheet's existing unreadable handling stays. Pure.
 */
function blockedMap({ wide, byPlace }) {
  const out = {};
  for (const [id, place, block] of typedBlocks({ wide, byPlace })) (out[id] = out[id] || {})[place] = block.message || 'A yearly limit is reached for this place.';
  return out;
}

/**
 * The limit type of each entry of blockedMap, `{ [productId]: { [place]: limitType } }` (same keys). The sheet needs it because a
 * block of the yearly AMOUNT (`annual_max_rate`) depends on the dose the tech enters, while a count or an interval block does not:
 * a refresh judges the program dose, so the chip reopens when the row's own dose changes. Pure.
 */
function blockedTypeMap({ wide, byPlace }) {
  const out = {};
  for (const [id, place, block] of typedBlocks({ wide, byPlace })) (out[id] = out[id] || {})[place] = block.type;
  return out;
}

function* typedBlocks({ wide, byPlace }) {
  for (const [id] of wide) {
    for (const place of PLACE_IDS) {
      const block = (byPlace[place].get(id) || []).find(refusesAtPlace);
      if (block) yield [id, place, block];
    }
  }
}

/**
 * The troubleAreas block of the lawn Fast Complete context, or `{}` (gate off): the closed list of places, the
 * lawn's known areas and the products a limit closes at a place.
 *   { troubleAreas: { v: 1, places, known, knownUnavailable, blocked } }
 */
async function buildContextBlock({ knex, svc, seed = null, readFailures, extraIds = null, products = seed?.products || [], rows = seed?.rows || new Map() }) {
  // Gate off, or a visit whose property cannot be resolved: no troubleAreas, so the sheet asks for no place (see propertyOf).
  const propertyId = await propertyOf(knex, svc);
  if (!propertyId) return {};
  const failed = (what, name) => (err) => {
    logger.warn(`[lawn-trouble-areas] ${what} unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    readFailures.add(name);
    return null;
  };
  // Products the sheet names that the month's recipe does not (Search-added rows, sent after /complete refused a place) are read too.
  const named = await withSearched(knex, products, extraIds).catch(failed('searched products', 'trouble_area_limits')) || products;
  const known = await loadActive(knex, propertyId).catch(failed('known areas', 'trouble_areas'));
  const read = await cappedByPlace({ knex, svc, products: named, rows }).catch(failed('place limits', 'trouble_area_limits'));
  return { troubleAreas: { v: 1, places: placeChoices(), known: known || [], knownUnavailable: known === null, blocked: read ? blockedMap(read) : {}, blockedTypes: read ? blockedTypeMap(read) : {} } };
}

const MAX_SEARCHED_PRODUCTS = 20;

// The products plus the named ids not already among them, with their catalog names ({ id, name }). Ids that are not uuids are ignored.
async function withSearched(knex, products, ids) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id).toLowerCase()).filter((id) => UUID_RE.test(id)))].slice(0, MAX_SEARCHED_PRODUCTS)
    .filter((id) => !products.some((product) => String(product.id).toLowerCase() === id));
  if (!wanted.length) return products;
  const found = await knex('products_catalog').whereIn('id', wanted).select('id', 'name');
  return [...products, ...found.map((row) => ({ id: row.id, name: row.name }))];
}

/**
 * The per-place blocks of products the sheet names (`ids`), in the context's shape: every product read has an entry (empty = open at every
 * place), a typed block names the place. Used by the treatment-guide answer for Search-added rows outside the month's recipe.
 */
async function searchedPlaceBlocks({ knex, svc, rows, ids }) {
  const products = await withSearched(knex, [], ids);
  if (!products.length) return { blocked: {}, types: {} };
  const result = await cappedByPlace({ knex, svc, products, rows });
  return { blocked: { ...Object.fromEntries(products.map((product) => [String(product.id), {}])), ...blockedMap(result) }, types: blockedTypeMap(result) };
}

// ── the /complete preflight ─────────────────────────────────────────────────

/**
 * The submitted rows the completion will record as SPOT treatments, by the very function the persistence uses
 * (complete-scheduled-service inferServiceReportApplicationMethod, same inputs: the catalog row, the submitted row with its `method` alias,
 * the lawn service line), so a row that omits its method, uses the alias or rides the catalog default is judged exactly as it will be stored.
 */
async function spotRowsOf(knex, products) {
  const { inferServiceReportApplicationMethod } = require('./complete-scheduled-service');
  const rows = (Array.isArray(products) ? products : []).filter((row) => row && typeof row === 'object');
  const ids = [...new Set(rows.map((row) => String(row.productId || '').toLowerCase()).filter((id) => UUID_RE.test(id)))];
  const catalog = new Map((ids.length ? await knex('products_catalog').whereIn('id', ids).select('*') : []).map((row) => [String(row.id).toLowerCase(), row]));
  return rows.filter((row) => inferServiceReportApplicationMethod(catalog.get(String(row.productId || '').toLowerCase()) || {}, row, 'lawn') === 'spot_treatment');
}

const UNMAPPED_REASON = 'Take-all is treated on mapped take-all areas only. Pick a mapped place, or add the fungicide through Search to map a new one.';

/**
 * The mapped-places rule for a take-all row that came from the guide CARD (`troubleSource: 'guide_card'`, the deliberate card the sheet
 * offers for the lawn's mapped areas): its place must hold an active take_all area of the property (400 lawn_place_not_mapped). A take-all row
 * that came through Search (`troubleSource: 'tech_tap'`) is the deliberate path that maps a NEW area and is not held to it. Only a product the
 * server itself identifies as a take-all row counts, so a mislabelled claim on any other product enforces nothing.
 */
async function unmappedRefusal({ knex, svc, spots, propertyId }) {
  // The card path is decided by the row's source alone; whether the PRODUCT is a take-all row is the server's call, never the sheet's tag.
  const claims = spots.filter((row) => row.troubleSource === 'guide_card' && placesOfInput(row).some(isPlace));
  if (!claims.length) return null;
  let takeAll;
  try {
    takeAll = (await require('./lawn-fast-complete').troubleTypeIdsFor(svc, knex)).takeAll;
  } catch (err) {
    // A read failure never refuses the completion; the store then keeps a card take-all row off any unmapped place (recordStore).
    logger.warn(`[lawn-trouble-areas] take-all products unavailable at completion for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
  const rows = claims.filter((row) => takeAll.has(String(row.productId || '').toLowerCase()));
  if (!rows.length) return null;
  // A warning only (owner 2026-11-26): a failed read of the mapped areas never stops the completion.
  let mapped;
  try {
    mapped = new Set((await loadActive(knex, propertyId)).filter((area) => area.type === 'take_all').map((area) => area.place));
  } catch (err) {
    logger.warn(`[lawn-trouble-areas] mapped take-all areas unavailable at completion for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
  // Every place the row names must be mapped; the refusal names the first one that is not.
  for (const row of rows) {
    const place = placesOfInput(row).find((id) => !mapped.has(id));
    // A warning, never a refusal (owner 2026-11-26, "everything should only be warned, never blocked from using, for now"):
    // the store still keeps a card take-all row off an unmapped place (recordStore), and the visit completes.
    if (place) logger.warn(`[lawn-trouble-areas] take-all card row on unmapped place ${place} for ${svc.id} (warning only)`);
  }
  return null;
}

// Every spot row names a closed-list place, or the first refusal.
function placeRefusal(spots) {
  for (const row of spots) {
    const places = placesOfInput(row);
    if (!places.length) return requiredRefusal((typeof row.name === 'string' && row.name.trim()) || null);
    if (!places.every(isPlace)) return { status: 400, payload: { error: 'That place is not on the list. Pick Front, Back, Left side or Right side.', code: 'lawn_place_invalid' } };
  }
  return null;
}

const requiredRefusal = (name) => ({
  status: 400,
  payload: { error: `Pick where on the lawn ${name || 'the spot treatment'} went.`, code: 'lawn_place_required' },
});

// The row as the completion will record it on the ledger (compliance.createComplianceRecords): the rate and its unit, the typed
// quantity in its base unit (a "/gal" mix concentration is stored as the base unit) and the spot area rounded to whole square feet.
// application-limits sizes it with the function that sizes a recorded ledger row, so a large typed quantity on a small spot counts
// at quantity over the row's own area, exactly as the closeout audit will count it.
function proposedRow(row) {
  const { baseQuantityUnit } = require('./inventory-units');
  const rate = parseFloat(row?.rate);
  const quantity = row?.totalAmount != null && row.totalAmount !== '' ? parseFloat(row.totalAmount) : null;
  const area = row?.areaUnit === 'sqft' && Number(row.areaValue) > 0 ? Math.round(Number(row.areaValue)) : null;
  return {
    application_rate: rate || null,
    rate_unit: row?.rateUnit || null,
    quantity_applied: Number.isFinite(quantity) ? quantity : null,
    quantity_unit: Number.isFinite(quantity) ? baseQuantityUnit(row.amountUnit || row.rateUnit || null) || null : null,
    area_treated_sqft: area,
  };
}

// The limit types a place may close on the sheet (a warning there; /complete refuses none, owner 2026-10-30): the product's OWN count,
// minimum interval and v13 yearly amount, the three the closeout audit judges (application-limits auditHardCountLimits). The shared active-ingredient cap, a stored yearly rate,
// MOA rotation and everything else stay advisory after the fact, exactly as before the gate.
function refusesAtPlace(block) {
  const matchType = block.matchType || 'product';
  if (block.type === 'annual_max_apps' || block.type === 'min_interval_days') return matchType === 'product';
  return block.type === 'annual_max_rate' && matchType === 'v13_amount';
}

// What a place's limit read keeps: the blocks the sheet warns about there, and a read that failed (no type: the unknown stays unknown).
// The one predicate for every per-place answer (the context's map, the guide's, the weed and chinch decisions, the preflight).
const blocksAtPlace = (blocks) => (blocks || []).filter((block) => !block.type || refusesAtPlace(block));

/**
 * The /complete preflight of the places (called from preflightLawnFastCompletion while the gate is live): every spot
 * row names a closed-list place (400 lawn_place_required / lawn_place_invalid) and a take-all row sits on a mapped one.
 * A yearly limit never refuses here (owner 2026-10-30, after 09-28 "make these all a warning"): the sheet shows the limit's
 * words as a warning, the completion records the application, and the closeout audit (complete-scheduled-service.js,
 * recordedProductLimitFindings, after the commit) judges it AT its place and tells the office. Returns `{ status, payload }` or null.
 */
async function preflightPlaces({ knex = db, svc, products }) {
  // The places are off for a visit whose property cannot be resolved: nothing is asked and nothing is judged, as with the gate off.
  const propertyId = await propertyOf(knex, svc);
  if (!propertyId) return null;
  const spots = await spotRowsOf(knex, products);
  const missing = placeRefusal(spots);
  if (missing) return missing;
  return unmappedRefusal({ knex, svc, spots, propertyId });
}

module.exports = {
  PLACES,
  PLACE_IDS,
  TYPES,
  TYPE_IDS,
  SOURCES,
  refusesAtPlace,
  blocksAtPlace,
  proposedRow,
  isPlace,
  placeLabel,
  placeChoices,
  troubleTypeFor,
  loadActive,
  loadActiveAsOf,
  loadActiveLargePatch,
  isLargePatchTarget,
  hasAreaOfType,
  recordFromCompletion,
  autoExpireCleanAreas,
  clearArea,
  areaRowsOf,
  placesOfRecord,
  placesOfInput,
  placesSql,
  storedPlaces,
  placeFields,
  ledgerPlace,
  recordStore,
  cappedByPlace,
  propertyOf,
  blockedMap,
  blockedTypeMap,
  buildContextBlock,
  searchedPlaceBlocks,
  preflightPlaces,
  spotRowsOf,
};
