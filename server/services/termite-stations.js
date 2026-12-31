// Termite bait station map (station-map-v1) — the customer-scoped
// per-station layer behind the recurring "where are my stations" satellite
// map on termite bait service reports.
//
// Stations live in `termite_stations` (one row per physical in-ground
// station, per-customer station_number identity that survives retirement).
// The technician's satellite mark is stored in `geometry_image` using the
// SAME normalized local-shape contract as property_zones.geometry_image —
// { type: 'circle', cx, cy, r, ref: { lat, lng, zoom, width, height,
// capturedAt } }, coordinates normalized 0-1 against the 640×340 satellite
// image — so zone-drift re-anchoring (resolveZoneRowsImageDrift) applies to
// station pins unchanged.
//
// Per-visit status lives in `termite_station_checks` (one row per station
// per service_record, upserted so completion replays stay idempotent).
// Status vocabulary is fixed by the DB CHECK and the report legend in
// lockstep: 'ok' | 'activity' | 'serviced' | 'inaccessible'.
//
// Write payload contract (completion `termiteStations` and the office PUT):
//   { shape, status?, label?, ownedBy? }  → create a station (+ visit check)
//   { id, shape?, status?, label? }       → move/relabel and/or check
//   { id, retire: true }                  → retire (number is never reused)
// ownedBy ('customer' | 'waves') is CREATE-only and optional: it overrides
// the program/customer default so a rental customer can record an added
// station they bought outright. It is rejected on an existing station —
// ownership changes by owner action, never as a side effect of a pin move.
// Creates allocate station_number sequentially in payload order, so the
// client's provisional numbering (max existing + position) matches what the
// server persists.

const { sanitizeZoneShape } = require('./property-zones');
const { stampedDivergesSql } = require('./stamped-address');
const { resolveZoneRowsImageDrift } = require('./service-report/zone-drift');
const { parseETDateTime } = require('../utils/datetime-et');
const { savepointRead } = require('../utils/savepoint-read');
const { photoHere, rowsShownOn } = require('./station-map-photo');

const STATION_STATUSES = ['ok', 'activity', 'serviced', 'inaccessible'];
// Who owns a station. Matches the termite_stations.owned_by CHECK exactly —
// widening the vocabulary is a migration, not a new string at a call site
// (same house rule as the status set above). Only ever supplied on a CREATE:
// ownership of an existing station changes by a deliberate owner action, not
// as a side effect of a tech moving a pin.
const STATION_OWNERS = ['customer', 'waves'];
// Sized to the worst LEGAL payload, not the active cap: a full relayout of a
// capped property sends a status for every surviving station plus a retire
// AND a create for every replaced one — up to 3 × MAX_ACTIVE_STATIONS
// entries (Codex P2 ×2, PR #2714). This is purely a request-sanity bound;
// the active cap is enforced by stationCapWouldOverflow + the sync guard.
const MAX_ACTIVE_STATIONS = 80;
const MAX_STATION_ENTRIES = MAX_ACTIVE_STATIONS * 3;
const MAX_ACTION_ENTRIES = 10;

function isStationMapReportEnabled() {
  const raw = process.env.SERVICE_REPORT_STATION_MAP_ENABLED;
  if (raw == null || raw === '') return true;
  return !['0', 'false', 'no', 'off'].includes(String(raw).toLowerCase());
}

// Station programs: termite in-ground bait stations and exterior rodent
// bait stations share the registry/check tables and every write path —
// numbering, dedupe, occupancy, and report scoping are all per-program.
// Program order is ALSO the companion tie-break order (see
// stationProgramForProfile) — append new programs at the end so existing
// tie-break behavior never shifts.
const STATION_PROGRAMS = ['termite', 'rodent', 'trapping'];
const PROGRAM_TYPED_FLOW = {
  termite: 'termite_bait_station',
  rodent: 'rodent_bait_station',
  // Trap placements are registry assets too: persistent, numbered,
  // per-visit status — the typed flow that authorizes them is the trapping
  // completion itself (there is no separate "trap station" findings type).
  trapping: 'rodent_trapping',
};

function normalizeProgram(value) {
  return STATION_PROGRAMS.includes(value) ? value : 'termite';
}

// A completion may write stations only when the SERVER-resolved completion
// profile carries a station typed flow — as the primary findingsType or a
// declared companion. The profile is authoritative, never the client
// payload (same doctrine as the companionFindings authorization): a stale
// or crafted non-station completion body must not be able to mutate the
// customer's station registry or mint check rows. Returns the PROGRAM the
// profile authorizes ('termite' | 'rodent'), or null; the primary
// findingsType wins if a profile ever carried both.
function stationProgramForProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  for (const program of STATION_PROGRAMS) {
    if (profile.findingsType === PROGRAM_TYPED_FLOW[program]) return program;
  }
  const companions = Array.isArray(profile.companions) ? profile.companions : [];
  for (const program of STATION_PROGRAMS) {
    if (companions.some((companion) => companion && companion.type === PROGRAM_TYPED_FLOW[program])) {
      return program;
    }
  }
  return null;
}

function profileAllowsStationSync(profile) {
  return stationProgramForProfile(profile) != null;
}

// Pre-commit report-consistency guard (codex r2): a rodent visit whose
// station entries record bait consumption (status 'activity') must not ship
// beside an EXPLICIT bait_consumption of 'None' in the rodent typed
// findings — the customer report would state "None" and "K with bait
// consumption" on one page. Rodent-only by design: termite's station
// 'activity' status also covers live termites/mud tubing, which is not a
// strict contradiction of its bait-consumption select. An absent/unset
// select is left alone (nothing contradictory renders). Returns an error
// string for the route's 400, or null.
function rodentConsumptionConflict({ program, entries = [], findings = {} } = {}) {
  if (normalizeProgram(program) !== 'rodent') return null;
  const hasConsumption = (Array.isArray(entries) ? entries : [])
    .some((entry) => entry && entry.status === 'activity');
  if (!hasConsumption) return null;
  const consumption = String(findings?.bait_consumption ?? '').trim().toLowerCase();
  if (consumption !== 'none') return null;
  return 'a station is marked with bait consumption this visit, but the Bait consumption level reads "None" — reconcile them before completing';
}

// Trapping analog of rodentConsumptionConflict: a trap pin marked
// 'activity' (capture recorded) must not ship beside an EXPLICIT captures
// count of 0 in the rodent_trapping findings — the report would state
// "found no new captures" and "K with captures recorded" on one page. An
// empty/unset count passes (count fields mean "not recorded", never 0),
// and captures above zero are never checked against the pin count — one
// trap can hold multiple captures.
function trapCaptureConflict({ program, entries = [], findings = {} } = {}) {
  if (normalizeProgram(program) !== 'trapping') return null;
  const hasCapturePin = (Array.isArray(entries) ? entries : [])
    .some((entry) => entry && entry.status === 'activity');
  if (!hasCapturePin) return null;
  const captures = String(findings?.captures ?? '').trim();
  if (captures !== '0') return null;
  return 'a trap is marked with a capture this visit, but the Captures count reads 0 — reconcile them before completing';
}

// Station marks are point pins: the circle capture shape only, never rects.
// Returns the sanitized shape to persist, or null when malformed.
function sanitizeStationShape(shape) {
  const clean = sanitizeZoneShape(shape);
  if (!clean || clean.type !== 'circle') return null;
  return clean;
}

function normalizeLabel(value) {
  if (value == null) return null;
  const text = String(value).trim().slice(0, 120);
  return text || null;
}

// Exact-position identity for the replay-dedupe and occupancy guards: a
// resumed body carries byte-identical shapes, so identical normalized
// coordinates mean "the same pin", never two stations in one hole.
function positionKey(shape) {
  const parsed = typeof shape === 'string'
    ? (() => { try { return JSON.parse(shape); } catch { return null; } })()
    : shape;
  if (!parsed || parsed.cx == null || parsed.cy == null) return null;
  return `${Number(parsed.cx)}:${Number(parsed.cy)}`;
}

function sanitizeActions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => String(entry || '').trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, MAX_ACTION_ENTRIES);
}

// Route-level validation for a station entries payload. Returns an error
// string (400 material) or null when acceptable. `allowStatus: false` is the
// office desk flow — there is no visit to hang a check on, so a status there
// would silently vanish; reject it instead.
// `rejectServiced` is set when the visit DECLARES an initial trap setup.
// The map relabels an `ok` pin to "Set this visit", but `serviced` keeps
// its own label and its own summary line, so a setup could publish an
// immutable report reading "Traps set" beside "Serviced this visit" and
// "N serviced" (codex P1). Servicing presupposes the trap was already out
// — the same reason the prose guard treats "serviced" as a re-check verb —
// so the two are inconsistent DATA, resolved by the tech correcting
// whichever field is wrong rather than by relabelling the pin.
function validateStationEntriesBody(entries, { allowStatus = true, program = null, rejectServiced = false } = {}) {
  if (entries == null) return null;
  if (!Array.isArray(entries)) return 'termiteStations must be an array';
  if (entries.length > MAX_STATION_ENTRIES) {
    return `termiteStations supports at most ${MAX_STATION_ENTRIES} entries`;
  }
  const seenIds = new Set();
  // Two id-less creates at one exact position in a SINGLE payload can only
  // come from a stale/crafted client (the marking UI ignores taps on
  // existing pins) — reject rather than silently collapse them, or the
  // sender's counts would disagree with the registry. Payload-internal
  // only: a resumed body's creates match EXISTING rows, not each other,
  // so replays are unaffected.
  const seenCreatePositions = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      return 'each termiteStations entry must be an object';
    }
    const hasId = entry.id != null && String(entry.id).trim() !== '';
    if (entry.retire === true) {
      if (!hasId) return 'a retire entry needs the station id';
      if (entry.shape != null || entry.status != null) {
        return 'a retire entry cannot also carry a shape or status — send one intent per station';
      }
    } else {
      if (!hasId && entry.shape == null) {
        return 'each termiteStations entry needs a shape (new station) or an id (existing station)';
      }
      // A malformed shape must 400 here, not silently drop in the sync — the
      // completion sync is post-commit fail-soft, so a silent skip would lose
      // the tech's pin behind a successful completion.
      if (entry.shape != null) {
        const cleanShape = sanitizeStationShape(entry.shape);
        if (!cleanShape) {
          return 'a termiteStations shape must be a circle with coordinates normalized 0-1';
        }
        if (!hasId) {
          const createKey = positionKey(cleanShape);
          if (createKey && seenCreatePositions.has(createKey)) {
            return 'two new stations share the same position — remove the duplicate pin';
          }
          if (createKey) seenCreatePositions.add(createKey);
        }
      }
      if (entry.status != null) {
        if (!allowStatus) return 'station status only applies during a completion — the office save takes positions only';
        if (!STATION_STATUSES.includes(entry.status)) {
          return `station status must be one of: ${STATION_STATUSES.join(', ')}`;
        }
        if (rejectServiced && entry.status === 'serviced') {
          return 'a trap marked "Serviced" contradicts an initial setup — the traps went out on this visit; clear the serviced mark or set this visit to "Follow-up check"';
        }
      }
      if (entry.actions != null && !Array.isArray(entry.actions)) {
        return 'station actions must be an array of strings';
      }
      // Explicit ownership overrides the program/customer default, so a
      // rental customer can have an added station recorded as one they
      // BOUGHT (codex P2 — the mixed-set case the schema documents). Creates
      // only: re-stamping an existing row from a routine geometry save is
      // how a bought station would silently become a rented one. Termite
      // only (codex P2, round 3): rodent/trapping hardware is never sold, so
      // an ownedBy on those programs would relabel company traps as customer
      // property and drop them from the recovery index. The insert path
      // enforces the same rule unconditionally for callers that validate
      // without program context.
      if (entry.ownedBy != null) {
        if (hasId) {
          return 'station ownership is set when the station is created — it cannot be changed by a move or status save';
        }
        if (program && program !== 'termite') {
          return 'station ownedBy applies to termite bait stations only — rodent and trapping hardware is always Waves-owned';
        }
        if (!STATION_OWNERS.includes(entry.ownedBy)) {
          return `station ownedBy must be one of: ${STATION_OWNERS.join(', ')}`;
        }
      }
    }
    if (hasId) {
      const key = String(entry.id);
      // Two entries for one station would race the later one's intent against
      // the earlier one's — reject the ambiguity instead of guessing.
      if (seenIds.has(key)) return 'termiteStations has more than one entry for the same station';
      seenIds.add(key);
    }
  }
  return null;
}

/**
 * Pre-commit active-cap check shared by /complete and the office PUT. Nets
 * the payload against the customer's ACTIVE rows with the SAME arithmetic
 * the sync will apply — that alignment is what makes the 400 trustworthy
 * (anything that passes here cannot be silently cap-skipped post-commit):
 *  - only retires that target a real active station free a slot (the sync
 *    skips bogus/foreign ids, so they must not free one here);
 *  - a create at an exact active position is the sync's replay/occupied
 *    dedupe and adds no row — EXCEPT when that occupant is itself retired
 *    in this payload (same-hole replacement), which genuinely inserts.
 * Never runs before the route's replay machinery needs it to be safe: a
 * resumed body's creates all match the positions the first pass persisted,
 * so they net to zero and the retry sails through to the stored-response
 * path instead of 400ing an already-committed completion.
 */
async function stationCapWouldOverflow(db, customerId, entries = [], program = 'termite') {
  const net = await stationChanges(db, customerId, entries, program);
  if (!net?.created) return false; // nothing new, or pre-migration — the sync no-ops anyway
  return net.active - net.retiredIds.length + net.created > MAX_ACTIVE_STATIONS;
}

const isStationCreate = (entry) => !!entry && entry.retire !== true && (entry.id == null || String(entry.id).trim() === '') && entry.shape != null;

/** What the sync will do with this payload: the active rows now, the ones it retires and how many it adds. Null when the table cannot be read. */
async function stationChanges(db, customerId, entries, program) {
  const list = Array.isArray(entries) ? entries : [];
  const activeRows = await savepointRead(db, (k) => k('termite_stations')
    .where({ customer_id: customerId, is_active: true, program: normalizeProgram(program) })
    .select('id', 'geometry_image'))
    .catch(() => null);
  if (!activeRows) return null;
  const byId = new Map(activeRows.map((row) => [String(row.id), row]));
  const retiredIds = [...new Set(list.filter((entry) => entry?.retire === true).map((entry) => String(entry.id)))].filter((id) => byId.delete(id));
  const spots = stationsByPosition(byId.values());
  vacateMovedPositions(list, byId, spots);
  let created = 0;
  for (const entry of list) {
    const key = entry && entry.retire !== true ? positionKey(sanitizeStationShape(entry.shape)) : null;
    if (!key) continue;
    const station = byId.get(String(entry.id));
    if (station) takePosition(spots, station, key);
    else if (isStationCreate(entry) && !spots.has(key)) {
      created += 1;
      spots.set(key, entry);
    }
  }
  return { active: activeRows.length, retiredIds, created };
}

/**
 * Applies station registry writes (create / move / relabel / retire) for a
 * customer. Runs on the provided trx/knex; callers own transaction scope.
 *
 * @returns {{ created: number, moved: number, retired: number,
 *             skipped: string[], stationIdByIndex: Map<number, string> }}
 *          stationIdByIndex maps payload index → station id (created or
 *          existing) so check rows can be written for new stations too.
 */
// THE station roster lock, one key formula: a transaction-level advisory lock per
// (customer, program), released at the end of the caller's transaction. Every
// write that changes which stations a property has (create, move, retire) takes
// it, and so does a completion that asserts the roster. LOCK ORDER: it is always
// the LAST lock taken. The office save and the post-commit sync take it first in
// their own transaction and then only read `customers` and write station rows,
// with no customer or visit row lock after it; the completion takes customer,
// then visit, then this. So no cycle.
function lockStationRoster(trx, customerId, program) {
  return trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`termite_stations:${customerId}:${normalizeProgram(program)}`]);
}

// The active stations by the spot they are in. The first one in a spot keeps it.
function stationsByPosition(stations) {
  const spots = new Map();
  for (const station of stations) {
    const key = positionKey(station.geometry_image);
    if (key && !spots.has(key)) spots.set(key, station);
  }
  return spots;
}

// Moves a station to a spot, and frees the one it leaves. False, and nothing changes, when another station is there.
function takePosition(spots, station, key) {
  const occupant = spots.get(key);
  if (occupant && occupant !== station) return false;
  const oldKey = positionKey(station.geometry_image);
  if (oldKey && spots.get(oldKey) === station) spots.delete(oldKey);
  spots.set(key, station);
  return true;
}

// Moves are judged by where every station ENDS, not by payload order: station A may
// take the spot station B leaves in the same save, and two may swap. When every
// destination is free of the others, of a new pin and of a station that stays, the
// movers' old spots are vacated up front; otherwise nothing changes here and the
// one-by-one occupancy check below refuses the clash.
function vacateMovedPositions(entries, activeById, activeByPosition) {
  const moves = entries.filter((entry) => entry?.id != null && entry.shape != null && activeById.has(String(entry.id)));
  const movers = new Set(moves.map((entry) => activeById.get(String(entry.id))));
  const keyOf = (entry) => positionKey(sanitizeStationShape(entry.shape));
  const taken = new Set(entries.filter((entry) => entry?.id == null && entry?.shape != null).map(keyOf));
  for (const entry of moves) {
    const key = keyOf(entry);
    const occupant = activeByPosition.get(key);
    if (!key || taken.has(key) || (occupant && !movers.has(occupant))) return;
    taken.add(key);
  }
  for (const [key, station] of [...activeByPosition]) if (movers.has(station)) activeByPosition.delete(key);
}

async function upsertStationsForCustomer(trx, { customerId, entries = [], program = 'termite' } = {}) {
  const summary = {
    created: 0, moved: 0, retired: 0, deduped: 0, skipped: [], stationIdByIndex: new Map(),
  };
  if (!customerId || !Array.isArray(entries) || !entries.length) return summary;
  const stationProgram = normalizeProgram(program);

  // Number allocation reads max(station_number) below, and the occupancy /
  // replay-dedupe guards read a point-in-time position snapshot — two
  // concurrent geometry writes for one customer (office PUT + a field
  // completion) could both read pre-write state and collide on the number
  // unique or stack two active pins in one hole (geometry has no DB
  // constraint). A per-customer advisory lock serializes every geometry
  // write (creates AND moves); it releases at transaction end, so this
  // function MUST run inside a transaction (both callers do). Status-only
  // payloads skip the lock.
  // A RETIRE changes the roster too, so it takes the same lock: a Fast Complete
  // station sheet completion holds it from its roster check to its commit
  // (visit-station-facts.js), and a retire must not land in between.
  const changesRoster = entries.some((entry) => entry && (entry.retire === true || entry.shape != null));
  if (changesRoster) await lockStationRoster(trx, customerId, stationProgram);

  // Who owns stations created in THIS write (owner 2026-07-26).
  //
  //  - rodent / trapping: ALWAYS Waves. That hardware is never sold — it is
  //    placed, serviced, and retrieved by us, so it belongs in the
  //    Waves-owned asset/recovery set unconditionally (codex P1: the earlier
  //    termite-only branch left it stamped 'customer', silently omitting
  //    every rodent station and trap from those counts).
  //  - termite: the only program with a purchase-vs-rent choice. Rented
  //    programs are stamped on the customer at estimate conversion, because
  //    the install visit that creates the pins has no view of the agreement
  //    that sold them.
  //
  // An explicit per-entry ownedBy still wins over both (see the create
  // below) so mixed sets — a renter buying an added station — are real and
  // not just aspirational. Fail-soft on the customer read: a row we cannot
  // load falls back to purchase rather than blocking the field save.
  let createdOwnedBy = stationProgram === 'termite' ? 'customer' : 'waves';
  if (stationProgram === 'termite') {
    try {
      const owner = await trx('customers').where({ id: customerId }).first('termite_stations_rented');
      if (owner?.termite_stations_rented) createdOwnedBy = 'waves';
    } catch (_err) { /* column not migrated yet / unreadable — keep the default */ }
  }

  // Program-scoped throughout: numbering, ownership, dedupe, occupancy and
  // the active cap are each per (customer, program) — a rodent save can
  // never renumber, move, or retire a termite pin, and vice versa.
  const existing = await trx('termite_stations')
    .where({ customer_id: customerId, program: stationProgram })
    .orderBy('station_number');
  const activeById = new Map(existing
    .filter((row) => row.is_active !== false)
    .map((row) => [String(row.id), row]));
  let activeCount = activeById.size;
  // Replay guard: a durable completion can resume after this post-commit
  // sync already ran but before the attempt was marked succeeded, replaying
  // the same body — id-less create entries would then insert duplicate
  // stations. A resumed body carries byte-identical shapes, so an active
  // station at the exact same normalized position IS that create: reuse it
  // (two physical stations never share one hole in the ground).
  const activeByPosition = stationsByPosition(activeById.values());
  // Numbers are never reused — allocate above the max across ALL rows,
  // retired included, so "station 7" keeps meaning the same hole in the
  // ground in every historical report.
  let nextNumber = existing.reduce((max, row) => Math.max(max, Number(row.station_number) || 0), 0) + 1;

  // Retire intents apply FIRST, regardless of payload order: the client
  // emits entries in station-number order, so a move onto the hole vacated
  // by a LATER retire entry would otherwise see the doomed occupant and be
  // skipped as position-occupied — and the follow-up retire would then
  // leave the registry with no station where the UI showed the moved pin.
  // Retires are independent of every other intent, so hoisting them is
  // side-effect-free.
  for (const entry of entries) {
    if (!entry || entry.retire !== true) continue;
    const hasId = entry.id != null && String(entry.id).trim() !== '';
    const station = hasId ? activeById.get(String(entry.id)) : null;
    if (!station) {
      summary.skipped.push(`retire:${entry.id || 'missing-id'}`);
      continue;
    }
    await trx('termite_stations')
      .where({ id: station.id, customer_id: customerId })
      .update({ is_active: false, retired_at: trx.fn.now(), updated_at: trx.fn.now() });
    // vacate the dedupe index — retiring a damaged station and dropping a
    // NEW pin in the same hole (in this same payload) is a replacement,
    // not a replay, and must insert a fresh row
    const retiredKey = positionKey(station.geometry_image);
    if (retiredKey && activeByPosition.get(retiredKey) === station) activeByPosition.delete(retiredKey);
    activeById.delete(String(station.id));
    activeCount -= 1;
    summary.retired += 1;
  }
  vacateMovedPositions(entries, activeById, activeByPosition);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] || {};
    const hasId = entry.id != null && String(entry.id).trim() !== '';

    if (entry.retire === true) continue; // applied in the first pass

    if (hasId) {
      const station = activeById.get(String(entry.id));
      if (!station) {
        // not this customer's station (or already retired) — never write
        // across the customer boundary on a client-supplied id
        summary.skipped.push(`station:${entry.id}`);
        continue;
      }
      const patch = {};
      if (entry.shape != null) {
        const shape = sanitizeStationShape(entry.shape);
        if (!shape) {
          summary.skipped.push(`station:${entry.id}`);
          continue;
        }
        // Re-keys the dedupe index too: a later create at this station's OLD spot is a new station, one at its NEW spot a replay.
        if (takePosition(activeByPosition, station, positionKey(shape))) {
          patch.geometry_image = JSON.stringify(shape);
          station.geometry_image = patch.geometry_image;
        } else {
          // another ACTIVE station already sits at these exact coordinates —
          // persisting the move would stack two rows in one hole (stacked
          // report pins, diverging statuses for one physical station). Skip
          // the geometry write; the entry's status still lands below.
          summary.skipped.push(`station:${entry.id}:position-occupied`);
        }
      }
      if (entry.label !== undefined) patch.label = normalizeLabel(entry.label);
      if (Object.keys(patch).length) {
        await trx('termite_stations')
          .where({ id: station.id, customer_id: customerId })
          .update({ ...patch, updated_at: trx.fn.now() });
        if (patch.geometry_image) summary.moved += 1;
      }
      summary.stationIdByIndex.set(i, String(station.id));
      continue;
    }

    const shape = sanitizeStationShape(entry.shape);
    if (!shape) {
      summary.skipped.push('new:invalid-shape');
      continue;
    }
    const existingAtPosition = activeByPosition.get(positionKey(shape));
    if (existingAtPosition) {
      // completion-replay dedupe — the status check row still lands on the
      // already-created station via stationIdByIndex
      summary.deduped += 1;
      summary.stationIdByIndex.set(i, String(existingAtPosition.id));
      continue;
    }
    if (activeCount >= MAX_ACTIVE_STATIONS) {
      summary.skipped.push('new:station-cap');
      continue;
    }
    const [created] = await trx('termite_stations')
      .insert({
        customer_id: customerId,
        station_number: nextNumber,
        program: stationProgram,
        label: normalizeLabel(entry.label),
        geometry_image: JSON.stringify(shape),
        // Validated per-entry override wins over the program/customer
        // default; absent, the default applies. TERMITE ONLY (codex P2,
        // round 3): enforced here as well as in the validator, because the
        // completion path validates without program context — rodent and
        // trapping hardware must never be recordable as customer property.
        owned_by: (stationProgram === 'termite' && STATION_OWNERS.includes(entry.ownedBy))
          ? entry.ownedBy
          : createdOwnedBy,
      })
      .returning('*');
    nextNumber += 1;
    activeCount += 1;
    summary.created += 1;
    if (created?.id) {
      activeById.set(String(created.id), created);
      summary.stationIdByIndex.set(i, String(created.id));
      const createdKey = positionKey(shape);
      if (createdKey) activeByPosition.set(createdKey, created);
    }
  }

  return summary;
}

/**
 * Completion-time sync: registry writes + per-visit check rows in one
 * transaction. Check rows upsert on (station_id, service_record_id) so a
 * completion replay/resume lands the same state instead of throwing.
 */
async function syncStationsForCompletion(db, { customerId, serviceRecordId, entries = [], program = 'termite' } = {}) {
  if (!customerId || !Array.isArray(entries) || !entries.length) {
    return { created: 0, moved: 0, retired: 0, checksApplied: 0, skipped: [] };
  }
  return db.transaction(async (trx) => {
    const summary = await upsertStationsForCustomer(trx, { customerId, entries, program });
    let checksApplied = 0;
    if (serviceRecordId) {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] || {};
        if (entry.retire === true || entry.status == null) continue;
        if (!STATION_STATUSES.includes(entry.status)) continue;
        const stationId = summary.stationIdByIndex.get(i);
        if (!stationId) continue;
        await trx('termite_station_checks')
          .insert({
            station_id: stationId,
            service_record_id: serviceRecordId,
            status: entry.status,
            actions: sanitizeActions(entry.actions),
            note: entry.note != null ? String(entry.note).trim().slice(0, 300) || null : null,
          })
          .onConflict(['station_id', 'service_record_id'])
          .merge({
            status: entry.status,
            actions: sanitizeActions(entry.actions),
            note: entry.note != null ? String(entry.note).trim().slice(0, 300) || null : null,
            updated_at: trx.fn.now(),
          });
        checksApplied += 1;
      }
    }
    const { stationIdByIndex, ...counts } = summary;
    return { ...counts, checksApplied };
  });
}

// Capture-UI payload slice: the customer's active stations across BOTH
// programs (each tagged), drift-resolved against the image being served
// (same contract as the zones list on /property-map). The marking surfaces
// filter to their visit's program. `staleMark` flags a stored pin hidden by
// drift resolution so the UI can ask for a re-drop instead of showing it as
// absent. `nextStationNumberByProgram` spans retired rows per program
// (numbers are never reused within a program) so the client's provisional
// numbering for new pins matches what the sync will allocate in payload
// order; `nextStationNumber` keeps the termite value for shape stability.
async function loadStationsForPropertyMap(db, customerId, imageContext) {
  // The query failure is swallowed here so a station outage never takes down
  // zone marking — but callers that INFER from an empty roster need to tell
  // "no stations" from "we could not look" (codex P2 on #3159). Every return
  // shape below carries `loaded`; consumers that only draw pins ignore it.
  let loaded = true;
  const rows = await db('termite_stations')
    .where({ customer_id: customerId })
    .orderBy('station_number')
    .catch(() => { loaded = false; return []; });
  const nextStationNumberByProgram = {};
  for (const program of STATION_PROGRAMS) {
    nextStationNumberByProgram[program] = rows
      .filter((row) => normalizeProgram(row.program) === program)
      .reduce((max, row) => Math.max(max, Number(row.station_number) || 0), 0) + 1;
  }
  const active = rows.filter((row) => row.is_active !== false);
  if (!active.length) {
    return {
      stations: [], nextStationNumber: nextStationNumberByProgram.termite, nextStationNumberByProgram, loaded,
    };
  }
  const resolved = resolveZoneRowsImageDrift(active, imageContext);
  return {
    stations: resolved.map((row, i) => ({
      id: row.id,
      number: row.station_number,
      program: normalizeProgram(row.program),
      label: row.label || null,
      geometryImage: row.geometry_image || null,
      staleMark: Boolean(active[i]?.geometry_image) && !row.geometry_image,
      savedImage: active[i]?.geometry_image || null, // as stored; station-plan.js withStationPhotos uses it and takes it off
    })),
    nextStationNumber: nextStationNumberByProgram.termite,
    nextStationNumberByProgram,
    loaded,
  };
}

// Scopes the station rows to THE VISIT the report describes. Report tokens
// are long-lived, so rendering the current registry would make historical
// reports mutate as the office later adds or retires stations (Codex P2,
// PR #2714). Primary rule: when the visit recorded per-station checks, the
// map shows exactly the checked stations (retired-later included — the row
// still existed for that visit). Fallback (no check rows — reports rendered
// between migration and the first checked visit): stations that existed on
// the visit's ET service day (created before end-of-day, not retired before
// start-of-day). Positions always render from the current row so drift
// re-anchoring and physical re-pins keep pointing at the real ground.
function selectStationRowsForVisit(stationRows, statusByStationId, serviceDate, visitCompletedAt = null) {
  if (statusByStationId.size > 0) {
    return stationRows.filter((row) => statusByStationId.has(String(row.id)));
  }
  return stationRowsOnVisitDay(stationRows, serviceDate, visitCompletedAt);
}

// The registry as it stood on the visit's ET service day — the NETWORK the
// visit's checks are a subset of. Used as the fallback map rows when a visit
// wrote no checks, and as the summary's denominator when it did: 12
// submitted checks on a 14-station property are "12 of 14", never "12 of 12"
// (codex P2 #3600 r29).
// `visitCompletedAt` (the record's completion timestamp) freezes the cutoff
// at the visit itself: a station created later the same ET day must not
// change an already-issued report's denominator (codex P2 #3600 r32). Falls
// back to end-of-day when the record carries no timestamp.
function stationRowsOnVisitDay(stationRows, serviceDate, visitCompletedAt = null) {
  const completedAt = visitCompletedAt ? new Date(visitCompletedAt) : null;
  const cutoffAt = completedAt && !Number.isNaN(completedAt.getTime()) ? completedAt : null;
  const dateStr = typeof serviceDate === 'string'
    ? serviceDate.slice(0, 10)
    : serviceDate instanceof Date && !Number.isNaN(serviceDate.getTime())
      ? serviceDate.toISOString().slice(0, 10)
      : null;
  if (!cutoffAt && (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr))) {
    // no visit anchor — active rows only (legacy behavior)
    return stationRows.filter((row) => row.is_active !== false);
  }
  // Two cutoffs (codex P2 #3600 r32 / r35): CREATIONS stop at the completion
  // instant (a station added later that day never changes an issued
  // report's denominator), while RETIREMENTS use the end of the ET service
  // day — the completion's own retire-all stamps retired_at after the
  // completion transaction, and those rows must not resurrect as "on file"
  // on the very report whose counts dropped to zero. (Hiding a station
  // retired later the same day one report early is the accepted safer
  // direction.)
  const dayEndOfDay = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? parseETDateTime(`${dateStr}T23:59:59`) : null;
  const dayEnd = cutoffAt || dayEndOfDay;
  const retireCutoff = dayEndOfDay && cutoffAt ? new Date(Math.max(dayEndOfDay.getTime(), cutoffAt.getTime())) : dayEnd;
  return stationRows.filter((row) => {
    const createdAt = row.created_at ? new Date(row.created_at) : null;
    if (createdAt && !Number.isNaN(createdAt.getTime()) && createdAt > dayEnd) return false;
    if (row.is_active === false) {
      const retiredAt = row.retired_at ? new Date(row.retired_at) : null;
      // a retired row with no timestamp can't be placed in time — keep it
      // off historical maps rather than resurrecting it everywhere
      if (!retiredAt || Number.isNaN(retiredAt.getTime())) return false;
      // Retired on or before the visit day → off THIS visit's map. A
      // retire-all completion writes no check rows (retires carry no
      // status), so it lands in this fallback — its just-retired pins must
      // not render as "on file" while the visit's counts dropped to zero.
      // The trade (an office retirement later the same ET day also hides
      // the pin on that morning's no-check report) shows the customer a
      // station that no longer exists one report early, which is the safer
      // direction than resurrecting removed stations.
      if (retiredAt <= retireCutoff) return false;
    }
    return true;
  });
}

// The picture under a customer's station map: the live one, or the photo AI placed the stations on (station-map-photo.js).
const mapPicture = (satelliteMap, photo) => {
  const { url, width, height } = photo || satelliteMap.live;
  return { image: { url, width: width || 640, height: height || 340 }, attributionText: (photo || satelliteMap).attributionText || '' };
};

// Only when every station on the map went in on this visit. In the summary, so every reader of the counts knows them for what they are.
const installMark = (installed, program, statuses) => (installed && program !== 'trapping' && statuses.every(Boolean) ? { installed: true } : {});

/**
 * Customer-report context for the station map. Pure given its inputs —
 * report-data supplies the rows (ACTIVE AND RETIRED — visit scoping happens
 * here), the visit's check rows and service date, the already-built
 * satellite context, the drift image context, and the viewer-visible typed
 * snapshot types.
 *
 * Renders ONLY for termite-bait-typed reports (primary or viewer-visible
 * companion): gating on the visible snapshot types keeps an internal_only
 * companion's station data off the customer copy, and keeps station pins
 * off unrelated (lawn/pest-only) reports for the same property.
 */
function buildStationMapReportContext({
  stationRows = [],
  checkRows = [],
  satelliteMap = null,
  // station-map-photo.js photosByProgram: pins and picture then share that photo's frame.
  photos = {},
  imageContext = {},
  typedTypes = [],
  serviceDate = null,
  // Completion timestamp — freezes the registry cutoff (see
  // stationRowsOnVisitDay).
  visitCompletedAt = null,
  // Declared trap SETUP: the pins went out on THIS visit, so every default
  // 'ok' pin means "set today", not "checked, nothing caught" — and the
  // summary counted them as inspected. Left unset, the map keeps its
  // re-check wording, so legacy reports are untouched (codex P1 on #3159).
  initialSetup = false,
  // The frozen typed traps_checked, when the snapshot carries one. Used only
  // to confirm the map and the typed finding agree before the map restates
  // that count in setup wording.
  typedTrapCount = null,
  // The visit put these bait stations in from its plan (station-plan.js): they are new, so nothing was inspected.
  installed,
} = {}) {
  if (!isStationMapReportEnabled()) return { available: false, reason: 'disabled' };
  // The visit's typed flow picks the PROGRAM: a rodent bait report renders
  // rodent pins only, a termite report termite pins only — a property with
  // both programs never co-renders them on one visit's map. typedTypes
  // arrives PRIMARY-FIRST from report-data ([snapshot.type, ...companions]),
  // and this selection must be IDENTICAL to what /complete's
  // stationProgramForProfile resolved when the checks were written (codex
  // r1+r2): a station PRIMARY wins outright; among COMPANIONS the tie
  // breaks in STATION_PROGRAMS order (termite first) — otherwise the report
  // renders one program's pins over the other program's recorded checks.
  const types = Array.isArray(typedTypes) ? typedTypes : [];
  const primaryProgram = STATION_PROGRAMS.find((p) => PROGRAM_TYPED_FLOW[p] === types[0]) || null;
  const companionProgram = STATION_PROGRAMS.find((p) => types.slice(1).includes(PROGRAM_TYPED_FLOW[p])) || null;
  const program = primaryProgram || companionProgram;
  if (!program) return { available: false, reason: 'not_station_visit' };
  const programRows = (Array.isArray(stationRows) ? stationRows : [])
    .filter((row) => normalizeProgram(row.program) === program);
  if (!programRows.length) {
    return { available: false, reason: 'no_stations' };
  }
  const statusByStationId = new Map();
  for (const check of Array.isArray(checkRows) ? checkRows : []) {
    if (check?.station_id != null && STATION_STATUSES.includes(check.status)) {
      statusByStationId.set(String(check.station_id), check.status);
    }
  }

  const visitRows = selectStationRowsForVisit(programRows, statusByStationId, serviceDate, visitCompletedAt);
  if (!visitRows.length) return { available: false, reason: 'no_stations' };

  // The visit's check evidence, counted from the persisted check rows —
  // INDEPENDENT of whether a basemap can render. A transient map-provider
  // outage must not erase activity-marked check rows from the report's
  // status (codex P2 #3600 r15); the unavailable branch below carries it as
  // `checkSummary` so status builders can still reconcile against it.
  const visitStatuses = visitRows.map((row) => statusByStationId.get(String(row.id)) || null);
  // Denominator = the network on the visit day (never smaller than the
  // rows the visit actually covered).
  const networkTotal = Math.max(visitStatuses.length, stationRowsOnVisitDay(programRows, serviceDate, visitCompletedAt).length);
  const summary = {
    total: networkTotal,
    checked: visitStatuses.filter((status) => status && status !== 'inaccessible').length,
    activity: visitStatuses.filter((status) => status === 'activity').length,
    serviced: visitStatuses.filter((status) => status === 'serviced').length,
    inaccessible: visitStatuses.filter((status) => status === 'inaccessible').length,
    ...installMark(installed, program, visitStatuses),
  };

  if (!satelliteMap?.available || !satelliteMap.live?.url) {
    return { available: false, reason: satelliteMap?.fallbackReason || 'satellite_unavailable', program, checkSummary: summary };
  }

  const photo = photoHere(photos[program], imageContext);
  const resolved = resolveZoneRowsImageDrift(rowsShownOn(photo, visitRows), photo || imageContext);
  const pins = [];
  for (const row of resolved) {
    const shape = typeof row.geometry_image === 'string'
      ? (() => { try { return JSON.parse(row.geometry_image); } catch { return null; } })()
      : row.geometry_image;
    if (!shape || shape.type !== 'circle') continue;
    const cx = Number(shape.cx);
    const cy = Number(shape.cy);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    pins.push({
      id: String(row.id),
      number: Number(row.station_number) || null,
      label: row.label || null,
      cx,
      cy,
      status: statusByStationId.get(String(row.id)) || null,
    });
  }
  // ALL-OR-NOTHING, like the zones satellite overlay: drift resolution (or a
  // malformed stored shape) can drop a single edge pin while the rest of the
  // visit's rows survive, and a partial map would publish a summary ("4 of 4
  // stations inspected") that contradicts the visit's frozen typed findings
  // and check rows. Every station this visit covered renders, or no map.
  if (pins.length !== visitRows.length || !pins.length) {
    // The check evidence is still real — only the drawing failed
    // (codex P2 #3600 r16).
    return { available: false, reason: 'marks_stale', program, checkSummary: summary };
  }

  // (pins.length === visitRows.length was enforced above, so the pin
  // statuses and `summary` describe the same rows.)

  return {
    available: true,
    program,
    // Trapping only: a setup declaration has no meaning for bait stations,
    // which are installed once and checked forever.
    //
    // A count disagreement suppresses only the NUMBER, never the stage. An
    // earlier revision withheld `initialSetup` entirely on a mismatch, on the
    // theory that the map then stayed neutral — it does not. Without the flag
    // the card falls back to re-check wording ("Checked — no capture",
    // "8 of 8 stations inspected"), so a declared setup published inspection
    // language beside "Traps set: 6" — a worse contradiction than the one the
    // withholding was meant to avoid (codex P2 round 9).
    //
    // The stage is declared by the tech and is not in dispute; only the count
    // is. The closeout autofills traps_checked from the pins but RELINQUISHES
    // the field once the tech hand-edits it, so the two can legitimately
    // diverge. So: keep the setup labels, and let the card drop the summary
    // line that would restate the disputed number.
    // Requires at least one PER-VISIT status. The post-completion station
    // sync is deliberately fail-soft, so a declared setup on a property that
    // already had mapped traps can persist its typed snapshot while writing
    // no check rows at all; selection then falls back to the standing
    // registry and every pin carries a null status. The setup intro would
    // say "the traps went out on this visit" over pins reading "On file (not
    // checked this visit)" (codex P2 round 10).
    //
    // This is NOT the round-9 mistake in reverse. There, withholding the
    // flag produced ACTIVE re-check wording ("Checked — no capture") because
    // the pins carried 'ok' statuses. Here they carry none, so the fallback
    // is genuinely neutral — "N stations on file" — and claims no
    // inspection. Dropping the setup treatment is the honest reading when
    // nothing records which pins participated.
    ...(initialSetup && program === 'trapping' && pins.some((pin) => pin.status)
      ? {
        initialSetup: true,
        setupCountVerified: typedTrapCount == null || typedTrapCount === summary.checked,
      }
      : {}),
    ...mapPicture(satelliteMap, photo),
    stations: pins,
    summary,
  };
}

// Customer-portal "current layout" map (My Plan service rows): ACTIVE
// stations for ONE program, each pinned with its LATEST recorded check
// status across all visits — unlike buildStationMapReportContext, which
// freezes one visit's checks so historical reports never mutate. Stations
// never checked pin as status null → the client renders the on-file state.
// Same context shape as the report builder so the shared StationMapCard
// renders both. Same all-or-nothing rule: drift resolution dropping a
// single pin would publish a summary that contradicts the registry, so
// every active station renders or no map.
function buildStationMapCurrentContext({
  stationRows = [],
  latestStatusByStationId = new Map(),
  satelliteMap = null,
  photos = {},
  imageContext = {},
  program = null,
} = {}) {
  // Validate the RAW parameter — normalizeProgram maps unknown values to
  // 'termite' (a legacy-row default), which would silently render the wrong
  // program's map for a bad caller.
  if (!STATION_PROGRAMS.includes(program)) {
    return { available: false, reason: 'unknown_program' };
  }
  const normalizedProgram = program;
  const programRows = (Array.isArray(stationRows) ? stationRows : [])
    .filter((row) => row.is_active !== false)
    .filter((row) => normalizeProgram(row.program) === normalizedProgram);
  if (!programRows.length) return { available: false, reason: 'no_stations' };
  if (!satelliteMap?.available || !satelliteMap.live?.url) {
    return { available: false, reason: satelliteMap?.fallbackReason || 'satellite_unavailable' };
  }

  const photo = photoHere(photos[program], imageContext);
  const resolved = resolveZoneRowsImageDrift(rowsShownOn(photo, programRows), photo || imageContext);
  const pins = [];
  for (const row of resolved) {
    const shape = typeof row.geometry_image === 'string'
      ? (() => { try { return JSON.parse(row.geometry_image); } catch { return null; } })()
      : row.geometry_image;
    if (!shape || shape.type !== 'circle') continue;
    const cx = Number(shape.cx);
    const cy = Number(shape.cy);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    const status = latestStatusByStationId.get(String(row.id)) || null;
    pins.push({
      id: String(row.id),
      number: Number(row.station_number) || null,
      label: row.label || null,
      cx,
      cy,
      status: STATION_STATUSES.includes(status) ? status : null,
    });
  }
  if (pins.length !== programRows.length || !pins.length) {
    return { available: false, reason: 'marks_stale' };
  }

  const summary = {
    total: pins.length,
    checked: pins.filter((pin) => pin.status && pin.status !== 'inaccessible').length,
    activity: pins.filter((pin) => pin.status === 'activity').length,
    serviced: pins.filter((pin) => pin.status === 'serviced').length,
    inaccessible: pins.filter((pin) => pin.status === 'inaccessible').length,
  };

  return {
    available: true,
    program: normalizedProgram,
    ...mapPicture(satelliteMap, photo),
    stations: pins,
    summary,
  };
}

// PDF cache-key component (same pattern as treatmentZonePdfSignature).
// buildStationMapReportContext deliberately reads CURRENT station geometry
// even for historical visits, and the report document now prints those pins
// into the cached artifact — so moving, adding or retiring a station must
// change the key, or a stale PDF keeps showing pins that have since moved.
// Returns '' when the visit has no stations, so non-station records keep
// their existing keys (no mass cache bust). Fail-soft: a lookup error must
// never block PDF serving.
// knex is REQUIRED — this module has no module-level db binding.

// The satellite-availability component of the station-map cache key.
//
// The placement section renders ONLY when the live basemap resolves
// (buildStationMapReportContext returns available:false otherwise), so
// availability is part of what the document prints: turning the provider on
// later must invalidate the map-less cached PDF (codex P2 r17). Mirrors the
// render gate's inputs — the satellite feature gate, a provider with live
// capability, and (for Google) the API key whose absence makes
// getLiveMapConfig return null (providers/google-maps-provider.js:28).
// Coordinates and zoom, the other live-config inputs, are hashed by the
// caller. 's0' = the section cannot render; 's1<provider>' = it can, keyed
// by provider so a provider swap also invalidates.
function stationMapSatelliteSignaturePart() {
  try {
    const { isSatelliteTreatmentMapEnabled, getBasemapProvider } = require('./maps/basemap-provider');
    const provider = isSatelliteTreatmentMapEnabled() ? getBasemapProvider() : null;
    if (provider?.capabilities?.canDisplayLive) {
      const keyed = provider.key === 'google_maps'
        ? !!(process.env.GOOGLE_STATIC_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY)
        : true;
      if (keyed) return `s1${provider.key}`;
    }
    return 's0';
  } catch {
    return 's0';
  }
}

async function stationMapPdfSignature(service, knex) {
  try {
    // Gate state is part of the key: flipping SERVICE_REPORT_STATION_MAP_ENABLED
    // either way changes whether pins render, so a gate flip must invalidate
    // (mirrors treatmentZonePdfSignature returning '' while disabled).
    if (!isStationMapReportEnabled()) return '';
    const customerId = service?.customer_id;
    if (!customerId || !knex) return '';
    const row = await knex('termite_stations')
      .where({ customer_id: customerId })
      .max({ updated: 'updated_at' })
      .count({ n: '*' })
      .first();
    const count = Number(row?.n || 0);
    if (!count) return '';
    const stamp = new Date(row?.updated || 0).getTime();
    // Per-visit STATUS is what the document actually prints (pin colours and
    // the outcome counts) and it lives in termite_station_checks, not in the
    // station rows — a completion replay can change a check's status via the
    // (station_id, service_record_id) upsert without touching any station, so
    // geometry alone would leave the cached PDF showing the old outcome.
    const checks = await knex('termite_station_checks')
      .whereIn('service_record_id', require('./finished-together').joinedStationMap(service).recordIds)
      .max({ updated: 'updated_at' })
      .count({ n: '*' })
      .first();
    const checkCount = Number(checks?.n || 0);
    // Only visits that can actually RENDER a placement map get a station
    // signature. A station customer's unrelated lawn or general-pest report
    // is rejected by buildStationMapReportContext as not_station_visit, so
    // signing it would let a station move invalidate healthy cached PDFs
    // that contain no map. Conservative on purpose: recorded checks OR a
    // station-program service line counts as a station visit — under-gating
    // costs a needless re-render, over-gating would leave a real placement
    // map stale, which is the worse failure.
    // Use the SAME typed-flow gate buildStationMapReportContext uses, read
    // from the same place report-data reads it (service_data's
    // typedReportSnapshot + companionReportSnapshots) — a keyword guess on
    // service_line missed legacy typed companion visits with no check rows
    // and a generic service label, which render current geometry and so must
    // invalidate when a station moves. Checks still count on their own.
    let typedTypes = [];
    try {
      const sd = typeof service?.service_data === 'string'
        ? JSON.parse(service.service_data)
        : (service?.service_data || {});
      const primary = sd?.typedReportSnapshot?.type || null;
      const companions = Array.isArray(sd?.companionReportSnapshots)
        ? sd.companionReportSnapshots.map((c) => c && c.type).filter(Boolean)
        : [];
      typedTypes = [primary, ...companions, ...require('./finished-together').joinedStationMap(service).types].filter(Boolean);
    } catch { typedTypes = []; }
    const stationVisit = checkCount > 0
      || STATION_PROGRAMS.some((prog) => typedTypes.includes(PROGRAM_TYPED_FLOW[prog]));
    if (!stationVisit) return '';
    const checkStamp = new Date(checks?.updated || 0).getTime();
    const checkPart = checkCount
      ? `c${checkCount}x${Number.isFinite(checkStamp) ? checkStamp : 0}`
      : '';
    // DRIFT INPUT: the printed cx/cy are resolved through
    // resolveZoneRowsImageDrift against the CURRENT map center, so a
    // re-geocode can move or drop pins with no station or check write at
    // all. Hash the center the coordinates are derived from, not just the
    // rows. The zoom is a constant (20): property_geometries stores none.
    // Resolve coordinates HERE, with the report's OWN precedence expression.
    // Two reasons this can't come from the caller's row or from customers
    // directly: (1) the paths that compose this key load different column
    // sets, so any input taken from `service` differs between them and the
    // expected key never matches the stored one — a permanent cache miss
    // that re-renders every emailed report; (2) the map centers on the
    // STAMPED visit coordinates when the stamp diverges from the primary
    // address, so hashing customers.latitude would both miss a corrected
    // stamp and re-render on unrelated primary-address edits. Reusing
    // stampedDivergesSql keeps this identical to report-data's center.
    const coords = await knex('service_records as sr')
      .leftJoin('scheduled_services as ss', 'sr.scheduled_service_id', 'ss.id')
      .leftJoin('customers as c', 'sr.customer_id', 'c.id')
      .where('sr.id', service.id)
      .first(
        knex.raw(`COALESCE(ss.lat, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.latitude END) as lat`),
        knex.raw(`COALESCE(ss.lng, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.longitude END) as lng`),
      )
      .catch(() => null);
    const lat = coords?.lat ?? null;
    const lng = coords?.lng ?? null;
    // FULL precision: report-data passes the raw coordinate into
    // resolveZoneRowsImageDrift, and at zoom 20 a 0.000001 degree change
    // shifts a pin measurably (and can push an edge pin out of frame), so
    // rounding here would leave a visibly stale PDF looking current.
    const centerPart = lat != null && lng != null ? `g${lat},${lng}` : '';
    return `-sm${count}x${Number.isFinite(stamp) ? stamp : 0}${checkPart}${centerPart}${stationMapSatelliteSignaturePart()}`;
  } catch {
    return '';
  }
}

module.exports = {
  stationMapPdfSignature,
  stationMapSatelliteSignaturePart,
  STATION_STATUSES,
  STATION_OWNERS,
  STATION_PROGRAMS,
  MAX_STATION_ENTRIES,
  MAX_ACTIVE_STATIONS,
  sanitizeStationShape,
  validateStationEntriesBody,
  profileAllowsStationSync,
  stationProgramForProfile,
  rodentConsumptionConflict,
  trapCaptureConflict,
  stationCapWouldOverflow,
  stationChanges,
  lockStationRoster,
  upsertStationsForCustomer,
  syncStationsForCompletion,
  loadStationsForPropertyMap,
  stationRowsOnVisitDay,
  buildStationMapReportContext,
  buildStationMapCurrentContext,
  isStationMapReportEnabled,
};
