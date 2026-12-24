'use strict';

// The stations AI planned for an install visit (station-placement.js), as the technician's sheet, the report writer and the
// completion use them (GATE_STATION_AI_PLACEMENT). A plan is not an installed station: it reaches termite_stations only
// inside a visit completed as Completed, in the same transaction as the visit's record.
const { stationAiPlacementLive } = require('../config/feature-gates');
const { resolveZoneRowsImageDrift } = require('./service-report/zone-drift');
const { photoBehind, photoHere } = require('./station-map-photo');
const { roundCentre } = require('./roof-imagery-geometry');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');

const TABLE = 'station_placement_plans';

// ── The plan on the sheet ─────────────────────────────────────────────────

const planned = (conn, visitId, program) => conn(TABLE).where({ scheduled_service_id: visitId, program, status: 'planned' });

async function sheetProgramOf(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first();
  return visit ? require('./visit-station-facts').stationSheetProgramFor(await resolveCompletionProfileForScheduledService(visit, conn)) : null;
}

const onFrame = (shape, frame) => resolveZoneRowsImageDrift([{ geometry_image: shape }], frame)[0].geometry_image;
const sameSpot = (a, b) => ['lat', 'lng'].every((key) => roundCentre(a?.[key]) === roundCentre(b?.[key]));

/**
 * What the visit's map payload gains: `stationPlan` { program, shapes } | null, and `stationPhoto`, the picture its stations
 * were placed on with each saved pin on it (`pins`), or null for Google's. No plan once the home ever had a station of the
 * program, or when the visit is at another spot than the one that was read.
 */
async function planForMap(conn, { visitId, payload }) {
  if (!payload.available || !payload.stationsLoaded) return payload;
  const program = await sheetProgramOf(conn, visitId);
  const saved = payload.stations.filter((station) => station.program === program);
  if (saved.length) {
    const photo = photoHere(await photoBehind(saved.map((station) => station.geometryImage)), payload.image);
    const pins = photo && Object.fromEntries(saved.map((station) => [station.id, station.geometryImage && onFrame(station.geometryImage, photo)]));
    return { ...payload, stationPlan: null, stationPhoto: photo && { ...photo, pins } };
  }
  const none = { ...payload, stationPlan: null, stationPhoto: null };
  if (!program || !stationAiPlacementLive() || payload.nextStationNumberByProgram[program] !== 1) return none;
  const shapes = (await planned(conn, visitId, program).first('spots'))?.spots || [];
  const photo = await photoBehind(shapes);
  if (!photo || !sameSpot(photo.center, payload.image.center)) return none;
  return { ...none, stationPlan: { program, shapes }, stationPhoto: photo };
}

/** The technician's own arrangement replaces the planned one. False when the visit has no open plan. */
async function savePlan(conn, { visitId, entries }) {
  const program = await sheetProgramOf(conn, visitId);
  const { sanitizeStationShape } = require('./termite-stations');
  const spots = entries.map((entry) => sanitizeStationShape(entry.shape));
  return !!program && (await planned(conn, visitId, program).update({ spots: JSON.stringify(spots), updated_at: conn.fn.now() })) === 1;
}

// ── Finishing the visit ───────────────────────────────────────────────────

/** The sheet's planned stations: every entry new, and the sheet saw no station on record. */
const isPlanCompletion = ({ visitOutcome, entries, stationRosterSeen }) => visitOutcome === 'completed' && Array.isArray(stationRosterSeen) && !stationRosterSeen.length
  && entries.length > 0 && entries.every((entry) => entry?.id == null && entry?.shape != null && entry.retire !== true);

/** Whether the completion's best-effort sync after the commit still has these to write. An install's planned stations went in with the visit's own transaction: a second write could bring back one moved since. */
const syncsAfterCommit = (completion) => Array.isArray(completion.entries) && completion.entries.length > 0 && !isPlanCompletion(completion);

const placeOf = (shape) => [shape?.cx, shape?.cy].map((n) => Number(n).toFixed(5)).concat(shape?.ref?.photo || '').join();

/** Whether the visit's open plan is the one these entries came from, pin for pin, read under the visit's row lock: a sheet loaded before another device moved a pin is refused. */
async function planCovers(trx, { visitId, program, entries }) {
  const plan = await planned(trx, visitId, program).forUpdate().first('spots');
  return !!plan && plan.spots.map(placeOf).join('|') === entries.map((entry) => placeOf(entry.shape)).join('|');
}

const markRecorded = (trx, { visitId, program }) => planned(trx, visitId, program).update({ status: 'recorded', updated_at: trx.fn.now() });

/** How many stations this visit is installing by its plan, for the report writer: 0 when it has none. */
async function plannedCount(conn, { visitId, program }) {
  if (!stationAiPlacementLive()) return 0;
  const visit = await conn('scheduled_services').where({ id: visitId }).first('customer_id');
  if (!visit || await conn('termite_stations').where({ customer_id: visit.customer_id, program }).first('id')) return 0;
  const plan = await planned(conn, visitId, program).first('spots');
  return plan?.spots?.length || 0;
}

/** Whether the visit put its stations in from its plan: the report's map then says installed, not inspected. */
const installedOn = async (conn, visitId) => !!visitId && !!(await conn(TABLE).where({ scheduled_service_id: visitId, status: 'recorded' }).first('id').catch(() => null));

module.exports = { syncsAfterCommit, installedOn, planForMap, savePlan, isPlanCompletion, planCovers, markRecorded, plannedCount };
