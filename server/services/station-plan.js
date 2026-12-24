'use strict';

// The stations AI planned for an install visit (station-placement.js), as the technician's sheet, the report writer and the
// completion use them (GATE_STATION_AI_PLACEMENT). A plan is not an installed station: it reaches termite_stations only
// inside a visit completed as Completed, in the same transaction as the visit's record.
const { stationAiPlacementLive } = require('../config/feature-gates');
const { resolveZoneRowsImageDrift } = require('./service-report/zone-drift');
const { latLngToWebMercatorPoint } = require('./service-report/map-projection');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');

const TABLE = 'station_placement_plans';
const EARTH_AROUND_M = 2 * Math.PI * 6378137;

// ── The photo behind the map ──────────────────────────────────────────────

/**
 * The county photo the stations were placed on, cut to exactly the frame of a map picture ({ center, zoom, width, height }):
 * { photo, url, attributionText }, or null for stations placed on Google's picture. Google's sits up to 10 ft off it.
 */
function countyMapPhoto(shapes, { center, zoom, width = 640, height = 340 } = {}) {
  const photo = shapes.map((shape) => shape?.ref?.photo).find(Boolean);
  const source = photo && require('./station-placement-read').sourceById(photo);
  if (!source || !Number.isFinite(Number(center?.lat)) || !Number.isFinite(Number(center?.lng))) return null;
  const metersPerPixel = EARTH_AROUND_M / (256 * (2 ** (Number(zoom) || 20)));
  const p = latLngToWebMercatorPoint(center.lat, center.lng);
  const [x, y] = [(p.x - 0.5) * EARTH_AROUND_M, (0.5 - p.y) * EARTH_AROUND_M];
  const [dx, dy] = [(width / 2) * metersPerPixel, (height / 2) * metersPerPixel];
  const url = require('./roof-imagery-geometry').exportRequestUrlForExtent(source, { xmin: x - dx, ymin: y - dy, xmax: x + dx, ymax: y + dy }, width * 2, height * 2);
  return { photo, url, attributionText: `Photo © ${source.label}` };
}

// ── The plan on the sheet ─────────────────────────────────────────────────

const planned = (conn, visitId, program) => conn(TABLE).where({ scheduled_service_id: visitId, program, status: 'planned' });

async function sheetProgramOf(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first();
  return visit ? require('./visit-station-facts').stationSheetProgramFor(await resolveCompletionProfileForScheduledService(visit, conn)) : null;
}

/**
 * What the visit's map payload gains: { stationPlan: { program, shapes } | null, stationPhoto }. No plan once the home has a
 * station of the program, or when the visit has moved to another home since (a spot that does not land on this picture).
 */
async function planForMap(conn, { visitId, payload }) {
  if (!payload.available || !payload.stationsLoaded) return payload;
  const photoOf = (shapes) => countyMapPhoto(shapes, payload.image);
  const saved = { ...payload, stationPlan: null, stationPhoto: photoOf(payload.stations.map((station) => station.geometryImage)) };
  if (!stationAiPlacementLive()) return saved;
  const program = await sheetProgramOf(conn, visitId);
  if (!program || payload.nextStationNumberByProgram[program] !== 1) return saved;
  const plan = await planned(conn, visitId, program).first('spots');
  const shapes = resolveZoneRowsImageDrift((plan?.spots || []).map((spot) => ({ geometry_image: spot })), payload.image).map((row) => row.geometry_image);
  if (!shapes.length || shapes.some((shape) => !shape)) return saved;
  return { ...saved, stationPlan: { program, shapes }, stationPhoto: photoOf(shapes) };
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
const isPlanCompletion = (entries, stationRosterSeen) => Array.isArray(stationRosterSeen) && !stationRosterSeen.length
  && entries.length > 0 && entries.every((entry) => entry?.id == null && entry?.shape != null && entry.retire !== true);

/** Whether the visit's open plan is the one these entries came from, read under the visit's row lock. */
async function planCovers(trx, { visitId, program, entries }) {
  const plan = await planned(trx, visitId, program).forUpdate().first('spots');
  return plan?.spots?.length === entries.length;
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

module.exports = { countyMapPhoto, planForMap, savePlan, isPlanCompletion, planCovers, markRecorded, plannedCount };
