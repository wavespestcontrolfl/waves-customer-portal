'use strict';

// The stations AI planned for an install visit (station-placement.js), as the technician's sheet, the report writer and the
// completion use them (GATE_STATION_AI_PLACEMENT). A plan is not an installed station: it reaches termite_stations only
// inside a visit completed as Completed, in the same transaction as the visit's record.
const { stationAiPlacementLive } = require('../config/feature-gates');
const { resolveZoneRowsImageDrift } = require('./service-report/zone-drift');
const { photoBehind, photoHere, isPhotoName } = require('./station-map-photo');
const { stampedDivergesSql } = require('./stamped-address');
const { roundCentre } = require('./roof-imagery-geometry');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');

const TABLE = 'station_placement_plans';

// A visit's booked home (scheduled_services ss, customers c), by the visit map's own rule (admin-dispatch.js property-map), and as a plan names it.
const HOME_LAT = `COALESCE(ss.lat, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.latitude END)`;
const HOME_LNG = `COALESCE(ss.lng, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.longitude END)`;
const homeKey = (lat, lng) => (lat == null || lng == null ? null : [lat, lng].map((degrees) => roundCentre(Number(degrees)).toFixed(5)).join(','));
async function bookedHome(conn, visitId) {
  const at = await conn('scheduled_services as ss').join('customers as c', 'c.id', 'ss.customer_id').where('ss.id', visitId).first(conn.raw(`${HOME_LAT} as lat`), conn.raw(`${HOME_LNG} as lng`));
  return at ? homeKey(at.lat, at.lng) : null;
}

// They use the bait station form at a home whose stations are already in the ground (services catalog). A termite install is
// booked as termite_bait or termite_installation_setup.
// A plan's `reason` once a technician has arranged its pins: the scheduler then leaves them alone.
const ARRANGED = 'arranged';
const NEVER_INSTALLS = ['termite_monitoring', 'termite_cartridge_replacement', 'termite_active_annual', 'termite_active_bait_quarterly'];

// A visit finished or called off has no plan to show or arrange.
const CLOSED = ['completed', 'cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
const isOpen = async (conn, visitId) => !!(await conn('scheduled_services').where({ id: visitId }).whereNotIn('status', CLOSED).first('id'));

// ── The plan on the sheet ─────────────────────────────────────────────────

const planned = (conn, visitId, program) => conn(TABLE).where({ scheduled_service_id: visitId, program, status: 'planned' });

async function sheetProgramOf(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first();
  return visit ? require('./visit-station-facts').stationSheetProgramFor(await resolveCompletionProfileForScheduledService(visit, conn)) : null;
}

/** Whether the switch is on and the visit's service can still be an install: a plan is shown, saved and finished by the same rule. */
async function canInstall(conn, visitId) {
  const visit = stationAiPlacementLive() && await conn('scheduled_services').where({ id: visitId }).first();
  return !!visit && !NEVER_INSTALLS.includes((await resolveCompletionProfileForScheduledService(visit, conn, { strict: true })).serviceKey);
}

const onFrame = (shape, frame) => resolveZoneRowsImageDrift([{ geometry_image: shape }], frame)[0].geometry_image;
const sameSpot = (a, b) => ['lat', 'lng'].every((key) => roundCentre(a?.[key]) === roundCentre(b?.[key]));

/**
 * A map payload with `stationPhotos`: by program, the picture its saved stations were placed on, with each pin on it (`pins`).
 * For every screen that draws them. The pins come from the stations as stored (`savedImage`): Google's map may have lost one
 * that still stands on its own photo.
 */
async function withStationPhotos(payload) {
  const saved = (payload.stations || []).map(({ savedImage, ...station }) => ({ station, shape: savedImage || station.geometryImage }));
  const stationPhotos = {};
  for (const program of new Set(saved.map(({ station }) => station.program))) {
    const own = saved.filter(({ station }) => station.program === program);
    const photo = photoHere(await photoBehind(own.map(({ shape }) => shape)).catch(() => null), payload.image);
    if (photo) stationPhotos[program] = { ...photo, pins: Object.fromEntries(own.map(({ station, shape }) => [station.id, shape && onFrame(shape, photo)])) };
  }
  const shown = ({ station, shape }) => {
    if (stationPhotos[station.program]?.pins[station.id]) return { ...station, staleMark: false };
    // Placed on a photo this map can't use: hidden, as a pin that no longer fits its picture is.
    return isPhotoName(shape?.ref?.photo) ? { ...station, geometryImage: null, staleMark: true } : station;
  };
  return { ...payload, ...(payload.stations ? { stations: saved.map(shown) } : {}), stationPhotos };
}

/**
 * What the visit's map payload gains: `stationPlan` { program, shapes } | null, and `stationPhoto`, the picture its stations
 * were placed on with each saved pin on it (`pins`), or null for Google's. No plan once the home ever had a station of the
 * program, or when the visit is at another spot than the one that was read.
 */
async function planForMap(conn, { visitId, payload: map }) {
  if (!map.available || !map.stationsLoaded) return map;
  const payload = await withStationPhotos(map);
  const program = await sheetProgramOf(conn, visitId);
  if (payload.stations.some((station) => station.program === program)) return { ...payload, stationPlan: null, stationPhoto: payload.stationPhotos[program] || null };
  const none = { ...payload, stationPlan: null, stationPhoto: null };
  if (!program || !(await isOpen(conn, visitId)) || !(await canInstall(conn, visitId)) || payload.nextStationNumberByProgram[program] !== 1) return none;
  const shapes = (await planned(conn, visitId, program).first('spots'))?.spots || [];
  const photo = await photoBehind(shapes);
  if (!photo || !sameSpot(photo.center, payload.image.center)) return none;
  return { ...none, stationPlan: { program, shapes }, stationPhoto: photo };
}

const placeOf = (shape) => [shape?.cx, shape?.cy].map((n) => Number(n).toFixed(5)).concat(shape?.ref?.photo || '').join();
const samePins = (a, b) => a.map(placeOf).join('|') === b.map(placeOf).join('|');

/**
 * The visit's open plan, locked, while it is still the one a sheet shows (`shapes`, pin for pin), the visit is still at the
 * home it was read for, and its service can still be an install; else null. So a sheet loaded before another device moved a pin, or before the switch went off, is refused.
 */
async function planShown(trx, { visitId, program, shapes }) {
  if (!program || !(await canInstall(trx, visitId))) return null;
  // Any station the home ever had, one retired since the sheet loaded too: this is not its install.
  if (await trx('termite_stations as t').join('scheduled_services as ss', 'ss.customer_id', 't.customer_id').where({ 'ss.id': visitId, 't.program': program }).first('t.id')) return null;
  const plan = await planned(trx, visitId, program).forUpdate().first('id', 'spots', 'home');
  return plan && samePins(plan.spots, shapes) && plan.home === await bookedHome(trx, visitId) ? plan : null;
}

/** The technician's own arrangement replaces the planned one (`seen`: the pins it was made from). False when that is not the visit's open plan. */
async function savePlan(conn, { visitId, entries, seen }) {
  const program = await sheetProgramOf(conn, visitId);
  const { sanitizeStationShape, MAX_ACTIVE_STATIONS } = require('./termite-stations');
  const spots = entries.map((entry) => sanitizeStationShape(entry.shape));
  // More than a home may hold could never be finished.
  if (spots.length > MAX_ACTIVE_STATIONS) return false;
  return conn.transaction(async (trx) => {
    const plan = await planShown(trx, { visitId, program, shapes: seen });
    // Every pin stays on the plan's own photo: without it the plan could not be shown again.
    if (!plan || !(await isOpen(trx, visitId)) || spots.some((spot) => spot?.ref?.photo !== plan.spots[0].ref.photo)) return false;
    await trx(TABLE).where({ id: plan.id }).update({ spots: JSON.stringify(spots), reason: ARRANGED, updated_at: trx.fn.now() });
    return true;
  });
}

// ── Finishing the visit ───────────────────────────────────────────────────

/** The sheet's planned stations: every entry new, and the sheet saw no station on record. */
const isPlanCompletion = ({ visitOutcome, entries, stationRosterSeen }) => visitOutcome === 'completed' && Array.isArray(stationRosterSeen) && !stationRosterSeen.length
  && entries.length > 0 && entries.every((entry) => entry?.id == null && entry?.shape != null && entry.status === 'ok' && entry.retire !== true);

/** The visit's activity score. An install's zero is the form's default, not a reading: it is not kept, so it never enters the home's trend. */
const scoreToKeep = (score, completion) => (score === 0 && isPlanCompletion({ ...completion, entries: completion.entries || [] }) ? null : score);

/**
 * The visit's frozen report copy (activity-indicators.js buildTypedReportSnapshot `facts`). When its planned stations went in it
 * is in an install's words, with the number that went in, and the reviewed report is the customer's only where it fits them
 * (never one that covers the pest visit too, `finishedWith`).
 */
function reportSnapshot(facts, completion) {
  const { buildTypedReportSnapshot, asStationInstall } = require('./service-report/activity-indicators');
  const entries = completion.entries || [];
  if (!isPlanCompletion({ ...completion, entries })) return buildTypedReportSnapshot(facts);
  const built = buildTypedReportSnapshot({ ...facts, values: { ...facts.values, stations_checked: String(entries.length) }, technicianReportBody: null });
  return asStationInstall(built, completion.body?.finishedWith ? null : facts.technicianReportBody);
}

/** Whether the completion's best-effort sync after the commit still has these to write. An install's planned stations went in with the visit's own transaction: a second write could bring back one moved since. */
const syncsAfterCommit = (completion) => Array.isArray(completion.entries) && completion.entries.length > 0 && !isPlanCompletion(completion);

/** Whether the visit's open plan is the one these entries came from. */
const planCovers = async (trx, { visitId, program, entries }) => !!(await planShown(trx, { visitId, program, shapes: entries.map((entry) => entry.shape) }));

const markRecorded = (trx, { visitId, program }) => planned(trx, visitId, program).update({ status: 'recorded', updated_at: trx.fn.now() });

/** How many stations this visit is installing by its plan, for the report writer: 0 when it has none. */
async function plannedCount(conn, { visitId, program }) {
  if (!stationAiPlacementLive()) return 0;
  const visit = await conn('scheduled_services').where({ id: visitId }).first('customer_id');
  if (!visit || await conn('termite_stations').where({ customer_id: visit.customer_id, program }).first('id')) return 0;
  const plan = await planned(conn, visitId, program).first('spots');
  return plan?.spots?.length || 0;
}

module.exports = { ARRANGED, HOME_LAT, HOME_LNG, NEVER_INSTALLS, homeKey, reportSnapshot, scoreToKeep, syncsAfterCommit, withStationPhotos, planForMap, savePlan, isPlanCompletion, planCovers, markRecorded, plannedCount };
