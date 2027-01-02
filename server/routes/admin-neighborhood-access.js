/**
 * Admin neighborhood gate-code directory (PR 3b of the gate-code directory).
 *
 * GET    /                          — neighborhoods with their gate entries
 *                                     (?q= search, ?filter=needs_confirm|missing_codes,
 *                                     ?county= that county's only, ?include_retired=1, ?limit,
 *                                     ?offset); ?neighborhood=<id>
 *                                     answers that one, an empty one too, with its homes
 * GET    /customers/:customerId/properties — the customer's active properties, each
 *                                     with its neighborhood and that neighborhood's live entries
 *                                     (a technician: their own customer's homes, names only)
 * PUT    /properties/:propertyId/neighborhood — the office links a property to a
 *                                     neighborhood ({ neighborhoodId }), creates one
 *                                     ({ create: { name, county } }) or clears it
 *                                     ({ neighborhoodId: null }); an office pick is never
 *                                     overwritten by the county lookup
 * POST   /:neighborhoodId/entries   — office adds an entry (active, confirmed now;
 *                                     other live codes there then need confirming).
 *                                     { unconfirmed: true }:
 *                                     needs_confirm, no confirmation date, nothing demoted
 * GET    /unplaced                  — homes the directory cannot place (owner ruling
 *                                     2026-10-26)
 * PATCH  /entries/:id               — edit an entry (a new value counts as confirmed),
 *                                     or { action: 'confirm' | 'retire' }; a confirm that
 *                                     sends `shown`, the code the office saw, is a 409 when
 *                                     another code is on file by then
 *                                     Both take gate_location (a Google Maps link or
 *                                     "lat, lng"; null clears): where the gate is, so
 *                                     a visit's Directions link routes through it
 *                                     (owner 2026-10-24). One pinned live entry per
 *                                     neighborhood (a second is 409). Read back as
 *                                     gateLocation.
 * POST   /visits/:visitId/entries   — from a visit: add a keypad code to that
 *                                     visit's neighborhood ({ code, gateLabel? });
 *                                     a stop in no active neighborhood saves it to
 *                                     the visit's home instead ({ scope: 'home' })
 *                                     and rings the office to place the home
 *                                     (owner 2026-12-20; services/visit-home-gate-code.js)
 * POST   /visits/:visitId/entries/:entryId/wrong — from a visit: report a
 *                                     neighborhood code wrong ({ code }: the code shown)
 * POST   /visits/:visitId/entries/:entryId/worked — the same, for a code that opened
 *                                     the gate (owner 2026-12-24): confirms that code and
 *                                     shows it first; the others keep their standing
 * GET    /mine, POST /mine/:neighborhoodId/entries, PATCH /mine/entries/:id — a technician's
 *                                     Gates tab (owner 2026-12-27): the neighborhoods of their
 *                                     stops now, a keypad code added or corrected there
 * POST   /:neighborhoodId/merge     — merge this neighborhood into another of the
 *                                     same county ({ into, dryRun? }); dryRun answers
 *                                     the same counts and writes nothing
 * POST   /merges/:mergeId/undo      — undo a merge (what nobody changed since)
 * GET    /merge-suggestions         — entries whose names read as one community
 * POST   /merge-suggestions/dismiss — "not the same" ({ sourceId, targetId }): never
 *                                     suggested again
 *                                     (merge: owner ruling 2026-10-25)
 *
 * A neighborhood's gate code is shared by every stop in it and is staff-only:
 * every route but the /visits, /mine and customer-homes ones requires full admin, and every
 * response is no-store. The /visits routes (owner ruling 2026-10-03) also admit a technician, only
 * through a visit assigned to them: an added code is live at once, a code
 * marked wrong drops to needs_confirm and the office decides. Two bells only: a code saved to an unplaced home, and a code that failed on two visits (services/gate-code-results.js). QR / app passes are stored as instructions only,
 * never as a code.
 *
 * Never log a code or an instructions value — ids and error codes only (knex
 * errors carry bindings, so err.message is never logged either).
 */
const express = require('express');
const db = require('../models/db');
const logger = require('../services/logger');
const { LAST_WORKED_SQL, recordResult } = require('../services/gate-code-results');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const {
  isKeypadCode, lockCommunity, matchKey, visitHomes, parseGateLocation,
} = require('../services/neighborhood-access');
const { isTechnicianRequest, lockOwnedLiveVisit } = require('../services/technician-visit-scope');
const { ownCustomerOnly } = require('../services/technician-visit-scope');
const { homesOnRoute } = require('../services/customers/tech-customer-home');
const { customerCodeRedactor } = require('../services/customer-code-redactor');
const { emitDispatchJobUpdate } = require('../services/dispatch-assignment');
const {
  mergeNeighborhood, undoMerge, mergesInto, suggestMerges, dismissSuggestion,
} = require('../services/neighborhood-merge');
const { unplacedHomes } = require('../services/neighborhood-naming');
const { cleanSearchInput } = require('../../shared/search-query.cjs');
const { saveHomeGateCode, ringUnplacedHome, closeUnplacedHomeBell } = require('../services/visit-home-gate-code');
const { openNeighborhoods, ringGateChange, closeGateChangeBell } = require('../services/technician-gates');

const router = express.Router();
router.use(adminAuthenticate);
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return next();
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCESS_TYPES = ['keypad', 'callbox', 'guard', 'pass', 'open', 'instructions'];
const STALE_MONTHS = 6;
const MAX_LABEL = 60;
const MAX_CODE = 100;
const MAX_INSTRUCTIONS = 1000;
const MAX_QUERY = 100;
const MAX_NAME = 120;
const COUNTIES = ['Manatee', 'Sarasota', 'Charlotte'];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const KEYPAD_CODE_ERROR = 'A keypad code is 3 to 8 digits, with an optional leading or trailing # or *';
const MAX_GATE_LOCATION = 2048;
const GATE_LOCATION_ERROR = 'Paste a Google Maps link that shows the gate\'s coordinates, or type them as lat, lng';

function logFailure(what, err) {
  logger.error(`[admin-neighborhood-access] ${what} failed (${(err && (err.code || err.name)) || 'error'})`);
}

function staleCutoff() {
  const d = new Date();
  d.setMonth(d.getMonth() - STALE_MONTHS);
  return d;
}

const isoOf = (time) => (time ? new Date(time).toISOString() : null);

function serializeEntry(row, { cutoff, conflicted, staffNames }) {
  const confirmedAt = row.last_confirmed_at || null;
  const basis = confirmedAt || row.created_at;
  return {
    id: row.id,
    gateLabel: row.gate_label,
    accessType: row.access_type,
    code: row.code || null,
    instructions: row.instructions || null,
    status: row.status,
    source: row.source,
    lastConfirmedAt: isoOf(confirmedAt),
    lastWorkedAt: isoOf(row.last_worked_at),
    stale: row.status === 'active' && !!basis && new Date(basis) < cutoff,
    conflict: conflicted && !!row.code && row.status !== 'retired',
    // Field provenance: who added it from a visit, and a standing "this code
    // is wrong" report (cleared when the office confirms or edits the value).
    addedBy: row.source_technician_id ? (staffNames.get(row.source_technician_id) || 'Staff') : null,
    markedWrongAt: isoOf(row.flagged_wrong_at),
    markedWrongBy: row.flagged_wrong_at ? (staffNames.get(row.flagged_wrong_by) || 'Staff') : null,
    // Where the gate is (owner 2026-10-24): a visit's Directions link routes
    // through it before the house. null = not set.
    gateLocation: gateLocationOf(row),
  };
}

// The service's conflict rule (neighborhoodHasCodeConflict): two or more
// live codes with at least one unconfirmed. Two codes the office has
// confirmed are two real gates, not a conflict.
function hasCodeConflict(entries) {
  const liveCodes = entries.filter((r) => r.code && r.status !== 'retired');
  return liveCodes.length > 1 && liveCodes.some((r) => r.status === 'needs_confirm');
}

function serializeHome(row) {
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.company_name || null,
    address: [row.address_line1, row.address_line2].filter(Boolean).join(', ') || null,
    // The customer's own words, which the office has not confirmed: this home gets no codes yet.
    unconfirmed: row.neighborhood_source === 'caller',
  };
}

function gateLocationOf(row) {
  if (row.gate_lat == null || row.gate_lng == null) return null;
  return { lat: Number(row.gate_lat), lng: Number(row.gate_lng) };
}

function positiveInt(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, max);
}

// The search as typed or dictated, without a sentence's closing punctuation ("Miramar.").
function directoryQuery(raw) {
  return cleanSearchInput(raw).replace(/[\s.,!?;:\u2026]+$/u, '').slice(0, MAX_QUERY);
}

function likePattern(q) {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// Single search for neighborhoods, places, gate labels, people, and addresses.
// Picker mode (?picker=1) stays on neighborhood names/aliases; directory mode
// also matches linked confirmed properties (never exposing private codes).
function directorySearchClause(like, picker) {
  const parts = [
    "n.name ILIKE ? ESCAPE '\\'",
    "CAST(n.subdivision_names AS text) ILIKE ? ESCAPE '\\'",
    `n.id IN (WITH RECURSIVE chain AS (
      SELECT m.merged_into_id AS at_id FROM neighborhoods m WHERE m.merged_into_id IS NOT NULL
        AND (m.name ILIKE ? ESCAPE '\\' OR CAST(m.subdivision_names AS text) ILIKE ? ESCAPE '\\')
      UNION
      SELECT x.merged_into_id FROM chain c JOIN neighborhoods x ON x.id = c.at_id WHERE x.merged_into_id IS NOT NULL
    ) SELECT at_id FROM chain)`,
  ];
  const bindings = [like, like, like, like];
  if (!picker) {
    parts.push(
      "COALESCE(n.county, '') ILIKE ? ESCAPE '\\'",
      `EXISTS (SELECT 1 FROM neighborhood_access na
        WHERE na.neighborhood_id = n.id AND na.status <> 'retired' AND na.gate_label ILIKE ? ESCAPE '\\')`,
      `EXISTS (SELECT 1 FROM customer_properties cp JOIN customers c ON c.id = cp.customer_id
        WHERE cp.neighborhood_id = n.id AND cp.active AND c.deleted_at IS NULL
          AND cp.neighborhood_source IS DISTINCT FROM 'caller'
          AND (CONCAT_WS(' ', c.first_name, c.last_name) ILIKE ? ESCAPE '\\'
            OR COALESCE(c.company_name, '') ILIKE ? ESCAPE '\\'
            OR COALESCE(cp.address_line1, '') ILIKE ? ESCAPE '\\'
            OR COALESCE(cp.city, '') ILIKE ? ESCAPE '\\'
            OR COALESCE(cp.zip, '') ILIKE ? ESCAPE '\\'
            OR COALESCE(cp.label, '') ILIKE ? ESCAPE '\\'
            OR COALESCE(cp.county_subdivision, '') ILIKE ? ESCAPE '\\'))`,
    );
    bindings.push(like, like, like, like, like, like, like, like, like);
  }
  return { sql: ` AND (${parts.join(' OR ')})`, bindings };
}

// Overlay the supplied text fields on the current entry; null on a bad type.
function mergeFields(input, current) {
  const merged = { ...current };
  for (const field of ['gate_label', 'access_type', 'code', 'instructions']) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue;
    const v = input[field];
    if (v === null && field !== 'gate_label' && field !== 'access_type') merged[field] = null;
    else if (typeof v === 'string') merged[field] = v.trim();
    else return { error: `${field} must be text` };
  }
  return { merged };
}

// The gate's map point, when the request carries one: `gate_location` is a
// pasted Google Maps link or "lat, lng" (parseGateLocation), or null to clear.
// Returns { value: {} } when the field is absent (an edit keeps the stored
// point), { error }, or { value: { gate_lat, gate_lng } }.
function gateLocationFields(input) {
  if (!Object.prototype.hasOwnProperty.call(input, 'gate_location')) return { value: {} };
  const raw = input.gate_location;
  if (raw === null || (typeof raw === 'string' && !raw.trim())) return { value: { gate_lat: null, gate_lng: null } };
  if (typeof raw !== 'string') return { error: 'gate_location must be text' };
  if (raw.length > MAX_GATE_LOCATION) return { error: `gate_location is limited to ${MAX_GATE_LOCATION} characters` };
  const point = parseGateLocation(raw);
  if (!point) return { error: GATE_LOCATION_ERROR };
  return { value: { gate_lat: point.lat, gate_lng: point.lng } };
}

// Merge the requested fields over the current entry and validate the result.
// Returns { error } or { value: { gate_label, access_type, code, instructions } }
// (plus gate_lat and gate_lng when the request carries gate_location).
function validateEntry(body, current) {
  const input = body && typeof body === 'object' ? body : {};
  const overlay = mergeFields(input, current);
  if (overlay.error) return overlay;
  const { merged } = overlay;
  const codeSupplied = Object.prototype.hasOwnProperty.call(input, 'code');

  const label = String(merged.gate_label || '').trim();
  if (!label) return { error: 'gate_label is required' };
  if (!ACCESS_TYPES.includes(merged.access_type)) return { error: 'access_type is not valid' };

  const rawCode = merged.code ? String(merged.code).trim() : '';
  const instructions = merged.instructions ? String(merged.instructions).trim() : '';
  const tooLong = [
    ['gate_label is', label, MAX_LABEL], ['code is', rawCode, MAX_CODE], ['instructions are', instructions, MAX_INSTRUCTIONS],
  ].find(([, value, max]) => value.length > max);
  if (tooLong) return { error: `${tooLong[0]} limited to ${tooLong[2]} characters` };

  let code = null;
  if (merged.access_type === 'keypad') {
    if (!rawCode) return { error: 'A keypad entry needs a code' };
    if (!isKeypadCode(rawCode)) return { error: KEYPAD_CODE_ERROR };
    code = rawCode.replace(/\s+/g, '');
  } else {
    // Passes and app QR codes are stored as instructions only, never as a code.
    if (codeSupplied && rawCode) return { error: 'Only keypad entries take a code; put other access details in instructions' };
    if (!instructions) return { error: 'This entry type needs instructions' };
  }
  // A keypad entry is its code alone (as the filer stores it): instructions
  // left over from an entry switched to keypad are cleared, never kept
  // beside the code where the keypad form cannot show or edit them.
  const location = gateLocationFields(input);
  if (location.error) return { error: location.error };
  return {
    value: {
      gate_label: label,
      access_type: merged.access_type,
      code,
      instructions: merged.access_type === 'keypad' ? null : (instructions || null),
      ...location.value,
    },
  };
}

// The office (or a fresh on-site code) answering a "this code is wrong" report.
const WRONG_REPORT_CLEARED = { flagged_wrong_at: null, flagged_wrong_by: null };
// Somebody else changed the code since this person read it: they see the new one before they answer for it.
const CODE_CHANGED = { status: 409, body: { error: 'That code was changed. Check the new one.', code: 'entry_changed' } };
// The time now, not when the transaction began: a confirmation that waited behind a wrong report is later than it.
const clockNow = (trx) => trx.raw('clock_timestamp()');

// Every other confirmed code in the neighborhood now needs confirming: a new
// code means one of them is stale or the community has two gates.
async function demoteOtherActiveCodes(trx, neighborhoodId, exceptId) {
  await trx('neighborhood_access')
    .where({ neighborhood_id: neighborhoodId, status: 'active' })
    .whereNotNull('code')
    .whereNot('id', exceptId)
    .update({ status: 'needs_confirm', updated_at: trx.fn.now() });
}

// One pinned gate per neighborhood (pre-push audit P1, 2026-10-24): the
// waypoint is "the pinned gate", so a second pin on another live entry would
// make the route pick one by sort order and could send a visit through the
// resident gate this exists to avoid. The office clears the first pin before
// setting another. Callers hold the neighborhood row lock, so two offices
// pinning two gates at once still end with one.
async function pinTakenElsewhere(trx, neighborhoodId, exceptId) {
  const q = trx('neighborhood_access')
    .where({ neighborhood_id: neighborhoodId })
    .whereNot('status', 'retired')
    .whereNotNull('gate_lat');
  if (exceptId) q.whereNot('id', exceptId);
  return !!(await q.first('id'));
}
const PIN_TAKEN_ERROR = 'Another gate in this neighborhood already has a location; clear it there first';
const CODE_TAKEN_ERROR = 'That code is already on file for this neighborhood';
// Which unique index a racing writer hit: the one-pin index
// (neighborhood_access_pin_uniq) or the live-code one.
const uniqueViolationMessage = (err) => (err.constraint === 'neighborhood_access_pin_uniq' ? PIN_TAKEN_ERROR : CODE_TAKEN_ERROR);

async function liveCodeTaken(trx, neighborhoodId, code, exceptId) {
  const q = trx('neighborhood_access')
    .where({ neighborhood_id: neighborhoodId })
    .whereNot('status', 'retired')
    .whereRaw('lower(code) = lower(?)', [code]);
  if (exceptId) q.whereNot('id', exceptId);
  return !!(await q.first('id'));
}

// A confirmed new code is the one that counts: any other live code there now needs
// confirming (the day feed flags it "confirm on site"). An unconfirmed one demotes nothing.
async function insertEntry(trx, neighborhoodId, entry, unconfirmed) {
  const status = unconfirmed ? 'needs_confirm' : 'active';
  const [ins] = await trx('neighborhood_access').insert({
    neighborhood_id: neighborhoodId, ...entry, status, last_confirmed_at: unconfirmed ? null : clockNow(trx),
  }).returning('id');
  const id = ins.id ?? ins;
  if (entry.code && !unconfirmed) await demoteOtherActiveCodes(trx, neighborhoodId, id);
  return { status: 201, body: { id, status } };
}

// ---- from a visit (technician or admin) --------------------------------------

// Declared BEFORE the router's requireAdmin below: these and /mine are the
// only routes a technician reaches here.

// Every open route screen refetches on dispatch:job_update: a shared code
// changed for every stop in the neighborhood, not only on the phone that
// sent it. Best effort, after the commit; the date set skips the
// route-quality refresh (no visit moved).
async function announceGateChange(req, result, visitId = req.params.visitId) {
  if (result.status >= 300) return;
  try {
    await emitDispatchJobUpdate({ jobId: visitId, actorId: req.technicianId, qualityDates: new Set() });
  } catch { /* the write stands; other screens catch up on their next load */ }
}

// A gate write always gives way. Other writers take the same rows in orders
// that cannot all be matched (the property writers lock the customer before
// its visits; the annual-prepay switch locks the visit before its customer),
// so instead of an order this transaction waits at most GATE_LOCK_WAIT_MS for
// any lock, well under Postgres's deadlock check, then rolls back and tries
// again. It can never be the transaction that makes a billing or property
// write fail; after the last try it answers "busy" and the technician retries.
const GATE_LOCK_WAIT_MS = 300;
const GATE_WRITE_TRIES = 3;
const BUSY = { status: 503, body: { error: 'That stop is busy right now. Try again in a moment.', code: 'busy' } };
const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK_DETECTED = '40P01';

async function gateWrite(work, busy = BUSY) {
  for (let attempt = 1; attempt <= GATE_WRITE_TRIES; attempt += 1) {
    try {
      return await db.transaction(async (trx) => {
        await trx.raw(`SET LOCAL lock_timeout = '${GATE_LOCK_WAIT_MS}ms'`);
        return work(trx);
      });
    } catch (err) {
      if (!err || ![LOCK_NOT_AVAILABLE, DEADLOCK_DETECTED].includes(err.code)) throw err;
      if (attempt < GATE_WRITE_TRIES) await new Promise((resolve) => { setTimeout(resolve, 50 * attempt); });
    }
  }
  return busy;
}

const NO_NEIGHBORHOOD = {
  status: 409,
  body: { error: 'This stop has no neighborhood yet. Ask the office to set one.', code: 'no_neighborhood' },
};

// The neighborhood of a visit this login may act on, read under the locks
// that make it stable, each waited for only briefly (see gateWrite):
//   1. the visit's CUSTOMER row, FOR SHARE. Every writer that adds a property,
//      changes the primary or relinks a neighborhood takes that row FOR
//      UPDATE first, so none of them can run until this commits and the
//      stop's neighborhood cannot move underneath the write;
//   2. the visit row (lockOwnedLiveVisit): a technician reaches only a visit
//      on their own route (assigned to them, not dead, inside the access
//      window, completed allowed), re-checked under the lock so a
//      reassignment or cancellation landing meanwhile cannot let a former
//      assignee's write through;
//   3. the neighborhood row (the lock every writer of its entries takes first).
// Returns { neighborhoodId } or { status, body }; a stop in no active
// neighborhood also carries `home` when it is at a live home.
const VISIT_COLUMNS = [
  'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.property_id',
  'scheduled_services.service_address_line1', 'scheduled_services.service_address_zip',
];

async function lockVisitNeighborhood(trx, req, visitId) {
  const notFound = { status: 404, body: { error: 'Visit not found' } };
  if (!UUID_RE.test(visitId)) return notFound;
  // The customer is read off the visit before any lock, then confirmed under
  // the visit's lock: a visit moved to another customer meanwhile is refused.
  const peek = await trx('scheduled_services').where({ id: visitId }).first('customer_id');
  if (!peek || !peek.customer_id) return notFound;
  await trx('customers').where({ id: peek.customer_id }).forShare().first('id');
  let visit;
  try {
    visit = await lockOwnedLiveVisit(trx, req, visitId, VISIT_COLUMNS, { allowCompleted: true });
  } catch (err) {
    // Not theirs and not there read the same: a technician learns nothing
    // about another route's visits.
    if (err && (err.status === 403 || err.status === 404)) return notFound;
    throw err;
  }
  if (visit.customer_id !== peek.customer_id) return notFound;
  const home = (await visitHomes(trx, [visit])).get(visit.id);
  // In no active neighborhood: a live home can still keep its own gate code.
  const none = { ...NO_NEIGHBORHOOD, ...(home?.live ? { home: { customerId: visit.customer_id, propertyId: home.propertyId } } : {}) };
  if (!home?.neighborhoodId) return none;
  const hood = await trx('neighborhoods').where({ id: home.neighborhoodId }).forUpdate().first('id', 'active');
  if (!hood || !hood.active) return none;
  return { neighborhoodId: home.neighborhoodId };
}

// Returns { error } or { value: { code, gate_label } }. Keypad codes only: an
// instruction may be meant for one house, so those stay with the office.
function validateVisitCode(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.code !== 'string' || !input.code.trim()) return { error: 'Enter the gate code' };
  const raw = input.code.trim();
  if (raw.length > MAX_CODE || !isKeypadCode(raw)) return { error: KEYPAD_CODE_ERROR };
  let label = 'Main gate';
  if (input.gateLabel !== undefined && input.gateLabel !== null) {
    if (typeof input.gateLabel !== 'string') return { error: 'gateLabel must be text' };
    label = input.gateLabel.trim() || label;
    if (label.length > MAX_LABEL) return { error: `gateLabel is limited to ${MAX_LABEL} characters` };
  }
  return { value: { code: raw.replace(/\s+/g, ''), gate_label: label } };
}

router.post('/visits/:visitId/entries', requireTechOrAdmin, async (req, res) => {
  const checked = validateVisitCode(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const { code, gate_label: gateLabel } = checked.value;
  try {
    const result = await gateWrite(async (trx) => {
      const where = await lockVisitNeighborhood(trx, req, req.params.visitId);
      // A home in no neighborhood keeps the code itself; the office is told to place it.
      if (where.home) return saveHomeGateCode(trx, { ...where.home, code, staffId: req.technicianId });
      if (where.status) return where;
      const { neighborhoodId } = where;
      const opened = { visitId: req.params.visitId, staffId: req.technicianId, code, worked: true };
      // The code that worked at the gate is the confirmed one (owner ruling
      // 2026-10-03): live at once, and every other confirmed code there now
      // needs confirming, the office-add rule.
      const existing = await trx('neighborhood_access')
        .where({ neighborhood_id: neighborhoodId })
        .whereNot('status', 'retired')
        .whereRaw('lower(code) = lower(?)', [code])
        .forUpdate()
        .first('id');
      if (existing) {
        // Already on file (perhaps unconfirmed or reported wrong): this is
        // fresh evidence for it. Who first filed it stays as recorded.
        await trx('neighborhood_access').where({ id: existing.id }).update({
          status: 'active', last_confirmed_at: clockNow(trx), updated_at: trx.fn.now(), ...WRONG_REPORT_CLEARED,
        });
        await demoteOtherActiveCodes(trx, neighborhoodId, existing.id);
        await recordResult(trx, { entryId: existing.id, ...opened });
        return { status: 200, body: { id: existing.id, status: 'active' } };
      }
      const [ins] = await trx('neighborhood_access').insert({
        neighborhood_id: neighborhoodId,
        gate_label: gateLabel,
        access_type: 'keypad',
        code,
        status: 'active',
        source: isTechnicianRequest(req) ? 'tech' : 'office',
        source_technician_id: req.technicianId,
        last_confirmed_at: clockNow(trx),
      }).returning('id');
      const newId = ins.id ?? ins;
      await demoteOtherActiveCodes(trx, neighborhoodId, newId);
      await recordResult(trx, { entryId: newId, ...opened });
      return { status: 201, body: { id: newId, status: 'active' } };
    });
    await announceGateChange(req, result);
    if (result.unplaced) await ringUnplacedHome(db, result.unplaced);
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err && err.code === '23505') return res.status(409).json({ error: 'That code is already on file for this neighborhood' });
    logFailure('visit add code', err);
    return res.status(500).json({ error: 'Could not save the gate code' });
  }
});

// What each answer from the gate writes. Wrong is flagged, never retired (owner ruling 2026-10-03): the schedule tags it
// "confirm on site" and the office decides. Worked confirms this code alone: another one there can be right too.
const GATE_ANSWERS = {
  worked: (trx) => ({ status: 'active', last_confirmed_at: clockNow(trx), ...WRONG_REPORT_CLEARED }),
  wrong: (trx, staffId) => ({ status: 'needs_confirm', flagged_wrong_at: trx.fn.now(), flagged_wrong_by: staffId }),
};

router.post(['/visits/:visitId/entries/:entryId/worked', '/visits/:visitId/entries/:entryId/wrong'], requireTechOrAdmin, async (req, res) => {
  const { entryId } = req.params;
  const answer = /\/worked\/?$/i.test(req.path) ? 'worked' : 'wrong';
  if (!UUID_RE.test(entryId)) return res.status(404).json({ error: 'Gate code not found' });
  // The code the technician was shown: an entry the office edited since is a
  // different code, never tested at the gate, and is not answered.
  const shown = req.body && typeof req.body.code === 'string' ? req.body.code.trim() : '';
  if (!shown) return res.status(400).json({ error: 'code is required' });
  try {
    const result = await gateWrite(async (trx) => {
      const where = await lockVisitNeighborhood(trx, req, req.params.visitId);
      if (where.status) return where;
      // Only a code of THIS visit's neighborhood, and only a code: an
      // unconfirmed instruction is hidden from the schedule, so flagging one
      // would remove it for every stop.
      const row = await trx('neighborhood_access')
        .where({ id: entryId, neighborhood_id: where.neighborhoodId })
        .whereNot('status', 'retired')
        .whereNotNull('code')
        .forUpdate()
        .first('id', 'code');
      if (!row) return { status: 404, body: { error: 'Gate code not found' } };
      if (row.code.toLowerCase() !== shown.toLowerCase()) {
        return { status: 409, body: { error: 'That code was changed. Check your route for the new one.', code: 'entry_changed' } };
      }
      const change = GATE_ANSWERS[answer](trx, req.technicianId);
      await trx('neighborhood_access').where({ id: entryId }).update({ ...change, updated_at: trx.fn.now() });
      await recordResult(trx, { entryId, visitId: req.params.visitId, staffId: req.technicianId, code: row.code, worked: answer === 'worked' });
      return { status: 200, body: { id: entryId, status: change.status } };
    });
    await announceGateChange(req, result);
    return res.status(result.status).json(result.body);
  } catch (err) {
    logFailure(`visit mark ${answer}`, err);
    return res.status(500).json({ error: answer === 'worked' ? 'Could not save that' : 'Could not report the gate code' });
  }
});

// ---- a technician's Gates tab ---------------------------------------------------
const NOT_YOURS = { status: 404, body: { error: 'That neighborhood is not on your route now' } };
const TAKEN = { status: 409, body: { error: CODE_TAKEN_ERROR } };

router.get('/mine', requireTechOrAdmin, async (req, res) => {
  try {
    const ids = [...(await openNeighborhoods(db, req)).keys()].filter((id) => !req.query.neighborhood || id === req.query.neighborhood);
    const hoods = await db('neighborhoods').whereIn('id', ids).where({ active: true }).orderByRaw('lower(name), id').select('id', 'name', 'county');
    const rows = await db('neighborhood_access').whereIn('neighborhood_id', ids).whereNot('status', 'retired').orderBy(['gate_label', 'created_at', 'id']).select('*', db.raw(`${LAST_WORKED_SQL} AS last_worked_at`));
    const staffNames = new Map((await db('technicians').whereIn('id', rows.map((r) => r.flagged_wrong_by).filter(Boolean)).select('id', 'name')).map((t) => [t.id, t.name]));
    const neighborhoods = hoods.filter((hood) => hood.name.toLowerCase().includes(directoryQuery(req.query.q).toLowerCase())).map((hood) => {
      const own = rows.filter((r) => r.neighborhood_id === hood.id);
      const conflicted = hasCodeConflict(own);
      // An instruction nobody confirmed may be meant for one house: the schedule hides it too.
      const entries = own.filter((r) => r.code || r.status === 'active').map((r) => serializeEntry(r, { cutoff: staleCutoff(), conflicted, staffNames }));
      return { id: hood.id, name: hood.name, county: hood.county || null, mergedIn: [], entries };
    });
    res.json({ neighborhoods, total: neighborhoods.length });
  } catch (err) {
    logFailure('own list', err);
    res.status(500).json({ error: 'Could not load gate codes' });
  }
});

// One write to a neighborhood of theirs, under the locks a write from the visit takes.
async function writeOwn(req, res, added, findNeighborhood, work) {
  const checked = validateVisitCode(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  try {
    let neighborhoodId, visitId;
    const result = await gateWrite(async (trx) => {
      neighborhoodId = await findNeighborhood(trx);
      visitId = (await openNeighborhoods(trx, req)).get(neighborhoodId);
      const where = await lockVisitNeighborhood(trx, req, visitId);
      // Asked again under the visit's lock: it may have been moved, finished or put on hold meanwhile.
      if (where.neighborhoodId !== neighborhoodId || !(await openNeighborhoods(trx, req, visitId)).has(neighborhoodId)) return NOT_YOURS;
      return work(trx, neighborhoodId, checked.value);
    });
    if (result.status < 300) await ringGateChange(db, { neighborhoodId, entryId: result.body.id, staffId: req.technicianId, added });
    await announceGateChange(req, result, visitId);
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err?.code === '23505') return res.status(409).json({ error: CODE_TAKEN_ERROR });
    logFailure('own write', err);
    return res.status(500).json({ error: 'Could not save the gate code' });
  }
}

router.post('/mine/:neighborhoodId/entries', requireTechOrAdmin, (req, res) => writeOwn(req, res, true, () => req.params.neighborhoodId, async (trx, neighborhoodId, value) => (
  await liveCodeTaken(trx, neighborhoodId, value.code) ? TAKEN
    : insertEntry(trx, neighborhoodId, { ...value, access_type: 'keypad', source: 'tech', source_technician_id: req.technicianId }, req.body.unconfirmed === true)
)));

router.patch('/mine/entries/:id', requireTechOrAdmin, (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Gate code not found' });
  const hoodOf = async (trx) => (await trx('neighborhood_access').where({ id }).first('neighborhood_id'))?.neighborhood_id;
  return writeOwn(req, res, false, hoodOf, async (trx, neighborhoodId, value) => {
    const row = await trx('neighborhood_access').where({ id, neighborhood_id: neighborhoodId, access_type: 'keypad' }).whereNot('status', 'retired').forUpdate().first('code');
    if (!row) return { status: 404, body: { error: 'Gate code not found' } };
    if (row.code !== req.body.shown) return CODE_CHANGED;
    if (await liveCodeTaken(trx, neighborhoodId, value.code, id)) return TAKEN;
    const corrected = value.code === row.code ? {} : {
      status: 'active', last_confirmed_at: clockNow(trx), source: 'tech', source_customer_id: null, source_technician_id: req.technicianId, ...WRONG_REPORT_CLEARED,
    };
    // No name sent: the entrance keeps its own. "Main gate" is for a new one.
    const named = typeof req.body.gateLabel === 'string' && req.body.gateLabel.trim();
    await trx('neighborhood_access').where({ id }).update({ code: value.code, ...(named && { gate_label: value.gate_label }), ...corrected, updated_at: trx.fn.now() });
    return { status: 200, body: { id } };
  });
});

const PROPERTY_COLUMNS = ['id', 'label', 'is_primary', 'address_line1', 'address_line2', 'city', 'zip', 'neighborhood_id', 'neighborhood_source'];

// The office, or a technician whose customer it is (owner 2026-12-30): the homes on their route with the neighborhood's name.
// Its codes stay with the visit and the Gates tab.
router.get('/customers/:customerId/properties', requireTechOrAdmin, ownCustomerOnly, async (req, res) => {
  const { customerId } = req.params;
  if (!UUID_RE.test(customerId)) return res.status(404).json({ error: 'Customer not found' });
  try {
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const props = await db('customer_properties').where({ customer_id: customerId, active: true })
      .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at' }, { column: 'id' }])
      .select(PROPERTY_COLUMNS);
    if (!isTechnicianRequest(req)) return res.json({ properties: await propertyViews(db, props) });
    const homes = await propertyViews(db, await homesOnRoute(req, customerId, props));
    const hide = await customerCodeRedactor(db, customerId);
    return res.json({ properties: homes.map(({ entries: _withTheVisit, neighborhood, ...home }) => ({
      ...home, label: hide(home.label), neighborhood: neighborhood && { ...neighborhood, name: hide(neighborhood.name) },
    })) });
  } catch (err) {
    logFailure('customer properties', err);
    return res.status(500).json({ error: 'Could not load the neighborhood' });
  }
});

// ---- the directory (admin only) -----------------------------------------------
router.use(requireAdmin);

function buildDirectoryWhere({ q, filter, picker, onlyId, cutoff, county }) {
  const bindings = [cutoff];
  // The picker, search, Missing codes and one asked for by id include active neighborhoods
  // even with zero homes and zero entries, so an empty one can be found, opened or reused.
  const includeEmpty = picker || Boolean(q) || filter === 'missing_codes' || Boolean(onlyId);
  let where = includeEmpty ? 'n.active' : 'n.active AND (COALESCE(f.live, 0) > 0 OR COALESCE(p.cnt, 0) > 0)';
  if (onlyId) {
    where += ' AND n.id = ?';
    bindings.push(onlyId);
  }
  if (filter === 'needs_confirm') where += ' AND (f.needs_confirm OR f.conflict OR f.stale)';
  else if (filter === 'missing_codes') where += ' AND COALESCE(f.live, 0) = 0';
  if (q) {
    const search = directorySearchClause(likePattern(q), picker);
    where += search.sql;
    bindings.push(...search.bindings);
  }
  // A merge stays inside one county, so its search asks for that county's only.
  if (COUNTIES.includes(county)) {
    where += ' AND n.county = ?';
    bindings.push(county);
  }
  return { where, bindings };
}

// A neighborhood's homes: the active ones of customers who are not archived. The count on each row is of these.
const homesOf = (neighborhoodId) => db('customer_properties as p').join('customers as c', 'c.id', 'p.customer_id')
  .where({ 'p.neighborhood_id': neighborhoodId, 'p.active': true }).whereNull('c.deleted_at')
  .orderByRaw("lower(COALESCE(NULLIF(CONCAT_WS(' ', NULLIF(c.first_name, ''), NULLIF(c.last_name, '')), ''), c.company_name)), p.address_line1, p.id")
  .select('p.id', 'p.customer_id', 'p.address_line1', 'p.address_line2', 'p.neighborhood_source', 'c.first_name', 'c.last_name', 'c.company_name');

router.get('/', async (req, res) => {
  try {
    const q = directoryQuery(req.query.q);
    const includeRetired = ['1', 'true'].includes(String(req.query.include_retired || ''));
    const limit = Math.max(1, positiveInt(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT));
    const offset = positiveInt(req.query.offset, 0, 1_000_000);
    const onlyId = req.query.neighborhood === undefined ? null : String(req.query.neighborhood);
    if (onlyId !== null && !UUID_RE.test(onlyId)) return res.status(400).json({ error: 'neighborhood must be an id' });
    const cutoff = staleCutoff();
    const picker = req.query.picker === '1';
    const { where, bindings } = buildDirectoryWhere({
      q, filter: req.query.filter, picker, onlyId, cutoff, county: req.query.county,
    });
    const matched = `WITH matched AS (
      SELECT n.id, n.name, n.county, COALESCE(p.cnt, 0)::int AS property_count
      FROM neighborhoods n
      LEFT JOIN (
        SELECT hp.neighborhood_id, count(*) AS cnt FROM customer_properties hp JOIN customers hc ON hc.id = hp.customer_id
        WHERE hp.active AND hp.neighborhood_id IS NOT NULL AND hc.deleted_at IS NULL GROUP BY hp.neighborhood_id
      ) p ON p.neighborhood_id = n.id
      LEFT JOIN (
        SELECT neighborhood_id,
          count(*) AS live,
          bool_or(status = 'needs_confirm') AS needs_confirm,
          bool_or(status = 'active' AND COALESCE(last_confirmed_at, created_at) < ?) AS stale,
          -- neighborhoodHasCodeConflict's rule: 2+ live codes, at least one unconfirmed.
          count(code) > 1 AND bool_or(code IS NOT NULL AND status = 'needs_confirm') AS conflict
        FROM neighborhood_access WHERE status <> 'retired' GROUP BY neighborhood_id
      ) f ON f.neighborhood_id = n.id
      WHERE ${where}
    )`;

    const total = Number((await db.raw(`${matched} SELECT count(*) AS total FROM matched`, bindings)).rows[0].total);
    const page = (await db.raw(
      `${matched} SELECT * FROM matched ORDER BY lower(name), id LIMIT ? OFFSET ?`,
      [...bindings, limit, offset],
    )).rows;

    const ids = page.map((r) => r.id);
    const entryRows = ids.length
      ? await db('neighborhood_access').whereIn('neighborhood_id', ids).orderBy([{ column: 'gate_label' }, { column: 'created_at' }, { column: 'id' }]).select('*', db.raw(`${LAST_WORKED_SQL} AS last_worked_at`))
      : [];
    const byNeighborhood = new Map(ids.map((id) => [id, []]));
    for (const row of entryRows) byNeighborhood.get(row.neighborhood_id).push(row);
    const staffIds = [...new Set(entryRows.flatMap((r) => [r.source_technician_id, r.flagged_wrong_by]).filter(Boolean))];
    const staffNames = new Map(staffIds.length
      ? (await db('technicians').whereIn('id', staffIds).select('id', 'name')).map((t) => [t.id, t.name])
      : []);
    const merged = await mergesInto(db, ids);
    const homes = onlyId && ids.length ? { properties: (await homesOf(onlyId)).map(serializeHome) } : {};

    const neighborhoods = page.map((n) => {
      const rows = byNeighborhood.get(n.id);
      const conflicted = hasCodeConflict(rows);
      return {
        id: n.id,
        name: n.name,
        county: n.county || null,
        propertyCount: n.property_count,
        hasConflict: conflicted,
        mergedIn: merged.get(n.id) || [],
        ...homes,
        entries: rows
          .filter((r) => includeRetired || r.status !== 'retired')
          .map((r) => serializeEntry(r, { cutoff, conflicted, staffNames })),
      };
    });
    res.json({ neighborhoods, total, limit, offset });
  } catch (err) {
    logFailure('list', err);
    res.status(500).json({ error: 'Could not load gate codes' });
  }
});

// Each property with its neighborhood and that neighborhood's live entries.
async function propertyViews(conn, props) {
  const ids = [...new Set(props.map((p) => p.neighborhood_id).filter(Boolean))];
  // A switched-off neighborhood is not shown (the directory hides it and the
  // picker refuses it): the property reads as not linked, with no codes.
  const hoods = ids.length ? await conn('neighborhoods').whereIn('id', ids).where({ active: true }).select('id', 'name', 'county') : [];
  const entryRows = ids.length
    ? await conn('neighborhood_access').whereIn('neighborhood_id', ids).whereNot('status', 'retired')
      .orderBy([{ column: 'gate_label' }, { column: 'created_at' }, { column: 'id' }])
    : [];
  const hoodById = new Map(hoods.map((h) => [h.id, h]));
  return props.map((p) => {
    const hood = hoodById.get(p.neighborhood_id);
    return {
      id: p.id,
      label: p.label || null,
      addressLine1: p.address_line1 || null,
      addressLine2: p.address_line2 || null,
      city: p.city || null,
      zip: p.zip || null,
      neighborhood: hood ? { id: hood.id, name: hood.name, county: hood.county || null } : null,
      neighborhoodSource: hood ? (p.neighborhood_source || null) : null,
      // An unconfirmed link (from the customer's own words) shows no entries until confirmed.
      entries: hood && p.neighborhood_source !== 'caller'
        ? entryRows.filter((e) => e.neighborhood_id === hood.id).map((e) => ({
          id: e.id,
          gateLabel: e.gate_label,
          accessType: e.access_type,
          code: e.code || null,
          instructions: e.instructions || null,
          status: e.status,
        }))
        : [],
    };
  });
}

// Returns { error } or { value: { neighborhoodId } | { create: { name, county } } }.
function validateLink(body) {
  const input = body && typeof body === 'object' ? body : {};
  const hasId = Object.prototype.hasOwnProperty.call(input, 'neighborhoodId');
  const hasCreate = Object.prototype.hasOwnProperty.call(input, 'create');
  if (hasId === hasCreate) return { error: 'Send either neighborhoodId or create' };
  if (hasId) {
    const id = input.neighborhoodId;
    if (id === null) return { value: { neighborhoodId: null } };
    if (typeof id !== 'string' || !UUID_RE.test(id)) return { error: 'neighborhoodId must be an id or null' };
    return { value: { neighborhoodId: id } };
  }
  const c = input.create && typeof input.create === 'object' ? input.create : null;
  if (!c) return { error: 'create needs a name and county' };
  const name = typeof c.name === 'string' ? c.name.replace(/\s+/g, ' ').trim() : '';
  if (!name) return { error: 'name is required' };
  if (name.length > MAX_NAME) return { error: `name is limited to ${MAX_NAME} characters` };
  if (!COUNTIES.includes(c.county)) return { error: `county must be one of ${COUNTIES.join(', ')}` };
  return { value: { create: { name, county: c.county } } };
}

router.put('/properties/:propertyId/neighborhood', async (req, res) => {
  const { propertyId } = req.params;
  if (!UUID_RE.test(propertyId)) return res.status(404).json({ error: 'Property not found' });
  const checked = validateLink(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const link = checked.value;
  try {
    const result = await db.transaction(async (trx) => {
      // The sweep's lock order: the customer's advisory lock, the customer row,
      // the property row, then the neighborhood (advisory lock + row), so an
      // office pick and the filer cannot deadlock or overwrite each other.
      const peek = await trx('customer_properties').where({ id: propertyId }).first('customer_id');
      if (!peek) return { status: 404, body: { error: 'Property not found' } };
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(peek.customer_id)]);
      const customer = await trx('customers').where({ id: peek.customer_id }).whereNull('deleted_at').forUpdate().first('id');
      if (!customer) return { status: 404, body: { error: 'Property not found' } };
      const prop = await trx('customer_properties').where({ id: propertyId, customer_id: peek.customer_id, active: true })
        .forUpdate().first('id');
      if (!prop) return { status: 404, body: { error: 'Property not found' } };

      let neighborhoodId = null;
      if (link.create) {
        const { name, county } = link.create;
        // The same lock and community match the county upsert uses, so a racing
        // writer of this community (any spelling) cannot insert a duplicate.
        const same = await lockCommunity(trx, county, name);
        const existing = same && await trx('neighborhoods').where({ id: same.id }).forUpdate().first('id', 'active');
        if (existing) {
          if (!existing.active) return { status: 409, body: { error: 'That neighborhood is switched off' } };
          neighborhoodId = existing.id;
        } else {
          const [ins] = await trx('neighborhoods').insert({
            name, county, match_key: matchKey(county, name), subdivision_names: JSON.stringify([]), source: 'office',
          }).returning('id');
          neighborhoodId = ins.id ?? ins;
        }
      } else if (link.neighborhoodId) {
        const hood = await trx('neighborhoods').where({ id: link.neighborhoodId }).forUpdate().first('id', 'active');
        if (!hood || !hood.active) return { status: 404, body: { error: 'Neighborhood not found' } };
        neighborhoodId = hood.id;
      }

      // Checked-at is stamped on a clear too, so the county lookup never
      // overwrites an office decision.
      await trx('customer_properties').where({ id: propertyId }).update({
        neighborhood_id: neighborhoodId,
        neighborhood_source: 'office',
        neighborhood_checked_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
      const updated = await trx('customer_properties').where({ id: propertyId }).first(PROPERTY_COLUMNS);
      return { status: 200, body: (await propertyViews(trx, [updated]))[0] };
    });
    if (result.status === 200) await closeUnplacedHomeBell(db, propertyId);
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err && err.code === '23505') return res.status(409).json({ error: 'That neighborhood already exists' });
    logFailure('link property', err);
    return res.status(500).json({ error: 'Could not save the neighborhood' });
  }
});

router.post('/:neighborhoodId/entries', async (req, res) => {
  const { neighborhoodId } = req.params;
  if (!UUID_RE.test(neighborhoodId)) return res.status(404).json({ error: 'Neighborhood not found' });
  const checked = validateEntry(req.body, { gate_label: 'Main gate' });
  if (checked.error) return res.status(400).json({ error: checked.error });
  const entry = checked.value;
  // "I have not seen this work" (owner ruling 2026-10-26): an old code is not
  // a confirmation. It files needs_confirm with no date and leaves every other
  // code as it is.
  const flag = req.body && req.body.unconfirmed;
  if (flag !== undefined && typeof flag !== 'boolean') return res.status(400).json({ error: 'unconfirmed must be true or false' });
  const unconfirmed = flag === true;
  try {
    const result = await db.transaction(async (trx) => {
      const hood = await trx('neighborhoods').where({ id: neighborhoodId }).forUpdate().first('id', 'active');
      if (!hood || !hood.active) return { status: 404, body: { error: 'Neighborhood not found' } };
      if (entry.code && await liveCodeTaken(trx, neighborhoodId, entry.code)) {
        return { status: 409, body: { error: 'That code is already on file for this neighborhood' } };
      }
      if (entry.gate_lat != null && await pinTakenElsewhere(trx, neighborhoodId)) {
        return { status: 409, body: { error: PIN_TAKEN_ERROR } };
      }
      return insertEntry(trx, neighborhoodId, { ...entry, source: 'office' }, unconfirmed);
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    // The live-code and one-pin unique indexes are the backstop for a racing writer.
    if (err && err.code === '23505') return res.status(409).json({ error: uniqueViolationMessage(err) });
    logFailure('add entry', err);
    return res.status(500).json({ error: 'Could not save the entry' });
  }
});

// Confirm answers for the code the office saw (`shown`). A technician's correction is live at once, so the code
// on file may be another one by now: that one is shown first.
async function confirmEntry(trx, row, shown) {
  if (shown !== undefined && (row.code || null) !== (shown || null)) return CODE_CHANGED;
  await trx('neighborhood_access').where({ id: row.id }).update({
    status: 'active', last_confirmed_at: clockNow(trx), updated_at: trx.fn.now(), ...WRONG_REPORT_CLEARED,
  });
  return { status: 200, body: { id: row.id, status: 'active' } };
}

router.patch('/entries/:id', async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Entry not found' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { action } = body;
  if (action !== undefined && !['confirm', 'retire'].includes(action)) {
    return res.status(400).json({ error: 'action must be confirm or retire' });
  }
  try {
    const result = await db.transaction(async (trx) => {
      // Lock order: neighborhood row, then the entry row (the same order the
      // filing service takes), so two writers on one gate cannot deadlock.
      const peek = await trx('neighborhood_access').where({ id }).first('neighborhood_id');
      if (!peek) return { status: 404, body: { error: 'Entry not found' } };
      await trx('neighborhoods').where({ id: peek.neighborhood_id }).forUpdate().first('id');
      const row = await trx('neighborhood_access').where({ id }).forUpdate().first();
      if (!row) return { status: 404, body: { error: 'Entry not found' } };

      if (action === 'retire') {
        if (row.status !== 'retired') {
          await trx('neighborhood_access').where({ id }).update({ status: 'retired', updated_at: trx.fn.now(), ...WRONG_REPORT_CLEARED });
        }
        return { status: 200, body: { id, status: 'retired' } };
      }
      if (row.status === 'retired') return { status: 409, body: { error: 'This entry is retired; add a new one instead' } };
      if (action === 'confirm') return confirmEntry(trx, row, body.shown);

      const checked = validateEntry(body, {
        gate_label: row.gate_label, access_type: row.access_type, code: row.code, instructions: row.instructions,
      });
      if (checked.error) return { status: 400, body: { error: checked.error } };
      const next = checked.value;
      if (next.code && await liveCodeTaken(trx, row.neighborhood_id, next.code, id)) {
        return { status: 409, body: { error: 'That code is already on file for this neighborhood' } };
      }
      if (next.gate_lat != null && await pinTakenElsewhere(trx, row.neighborhood_id, id)) {
        return { status: 409, body: { error: PIN_TAKEN_ERROR } };
      }
      // The office changing the value vouches for it: the entry is confirmed.
      // A label-only edit keeps its status and confirmation date.
      // The gate's map point is not the value: moving the pin never confirms
      // a code.
      const valueChanged = next.access_type !== row.access_type
        || (next.code || null) !== (row.code || null)
        || (next.instructions || null) !== (row.instructions || null);
      // The value is now the office's: it no longer comes from the customer
      // who filed it.
      const confirmation = valueChanged
        ? {
          status: 'active', last_confirmed_at: clockNow(trx), source: 'office', source_customer_id: null,
          source_technician_id: null, ...WRONG_REPORT_CLEARED,
        }
        : {};
      await trx('neighborhood_access').where({ id }).update({ ...next, ...confirmation, updated_at: trx.fn.now() });
      return { status: 200, body: { id, status: valueChanged ? 'active' : row.status } };
    });
    if (result.status < 300) await closeGateChangeBell(db, id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err && err.code === '23505') return res.status(409).json({ error: uniqueViolationMessage(err) });
    logFailure('update entry', err);
    return res.status(500).json({ error: 'Could not update the entry' });
  }
});

// ---- merge (owner ruling 2026-10-25) ---------------
// The office joins split entries of one community. Both routes yield to every
// other writer (gateWrite), so a merge never makes a property or visit write fail.
const MERGE_BUSY = { status: 503, body: { error: 'Those neighborhoods are busy right now. Try again in a moment.', code: 'busy' } };
const MERGE_REFUSALS = {
  not_found: [404, 'Neighborhood not found'],
  same: [400, 'Pick a different neighborhood to merge into'],
  county: [400, 'Both neighborhoods must be in the same county'],
  not_live: [409, 'One of these neighborhoods was merged or switched off. Reload the page.'],
  pins: [409, 'Both neighborhoods have a gate location. Clear one, then merge.'],
};
const UNDO_REFUSALS = {
  not_found: [404, 'Merge not found'],
  undone: [409, 'This merge was already undone'],
  changed: [409, 'These neighborhoods changed since the merge. Reload the page.'],
};

class DryRunDone extends Error {
  constructor(result) {
    super('dry run');
    this.result = result;
  }
}

router.post('/:neighborhoodId/merge', async (req, res) => {
  const sourceId = req.params.neighborhoodId;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!UUID_RE.test(sourceId)) return res.status(404).json({ error: 'Neighborhood not found' });
  if (typeof body.into !== 'string' || !UUID_RE.test(body.into)) return res.status(400).json({ error: 'into must be a neighborhood id' });
  const dryRun = body.dryRun === true;
  let result;
  try {
    result = await gateWrite(async (trx) => {
      const merged = await mergeNeighborhood(trx, { sourceId, targetId: body.into, actorId: req.technicianId || null });
      // A dry run answers the real counts, then rolls the transaction back.
      if (dryRun && !merged.error) throw new DryRunDone(merged);
      return merged;
    }, MERGE_BUSY);
  } catch (err) {
    if (err instanceof DryRunDone) result = { ...err.result, mergeId: null };
    else {
      if (err && err.code === '23505') return res.status(409).json({ error: 'These neighborhoods changed while merging. Reload the page.' });
      logFailure('merge', err);
      return res.status(500).json({ error: 'Could not merge the neighborhoods' });
    }
  }
  if (result.status) return res.status(result.status).json(result.body);
  if (result.error) {
    const [status, error] = MERGE_REFUSALS[result.error];
    return res.status(status).json({ error, code: result.error });
  }
  return res.status(dryRun ? 200 : 201).json({ ...result, dryRun });
});

router.post('/merges/:mergeId/undo', async (req, res) => {
  const { mergeId } = req.params;
  if (!UUID_RE.test(mergeId)) return res.status(404).json({ error: 'Merge not found' });
  try {
    const result = await gateWrite((trx) => undoMerge(trx, { mergeId, actorId: req.technicianId || null }), MERGE_BUSY);
    if (result.status) return res.status(result.status).json(result.body);
    if (result.error === 'later') {
      const name = result.laterName || 'another neighborhood';
      return res.status(409).json({ error: `Undo the later merge into ${name} first`, code: 'later' });
    }
    if (result.error) {
      const [status, error] = UNDO_REFUSALS[result.error];
      return res.status(status).json({ error, code: result.error });
    }
    return res.status(200).json(result);
  } catch (err) {
    if (err && err.code === '23505') return res.status(409).json({ error: 'A code changed since the merge. Fix it on the page, then undo.' });
    logFailure('undo merge', err);
    return res.status(500).json({ error: 'Could not undo the merge' });
  }
});

// Suggested merges (owner ruling 2026-10-25): a list for the office; a person
// always taps Merge, nothing here merges.
router.get('/merge-suggestions', async (req, res) => {
  try {
    return res.json({ suggestions: await suggestMerges(db) });
  } catch (err) {
    logFailure('merge suggestions', err);
    return res.status(500).json({ error: 'Could not load suggested merges' });
  }
});

router.post('/merge-suggestions/dismiss', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { sourceId, targetId } = body;
  if (typeof sourceId !== 'string' || !UUID_RE.test(sourceId) || typeof targetId !== 'string' || !UUID_RE.test(targetId)) {
    return res.status(400).json({ error: 'sourceId and targetId must be neighborhood ids' });
  }
  try {
    const ok = await db.transaction((trx) => dismissSuggestion(trx, { sourceId, targetId, actorId: req.technicianId || null }));
    if (!ok) return res.status(404).json({ error: 'Neighborhood not found' });
    return res.json({ dismissed: true });
  } catch (err) {
    logFailure('dismiss suggestion', err);
    return res.status(500).json({ error: 'Could not save that answer' });
  }
});

// Homes not placed (owner ruling 2026-10-26): a list for the office. Linking
// one is the office pick above (PUT /properties/:id/neighborhood); nothing
// here links.
router.get('/unplaced', async (req, res) => {
  try {
    return res.json({ homes: await unplacedHomes() });
  } catch (err) {
    logFailure('unplaced homes', err);
    return res.status(500).json({ error: 'Could not load homes not placed' });
  }
});

module.exports = router;
