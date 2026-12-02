/**
 * Ads follow the route, step 1: record only ($0) (owner-approved plan "Ads Follow the Route").
 *
 * With the 2-hour ad budget cron, this writes down, for each technician, the areas he works today and tomorrow (ET),
 * his room, and the ZIP list a route-following "fill ad" would use. A later step reads the records for a week and
 * then lets a rule act on them. This module changes no budget, campaign, visit or message, and makes NO Google Ads
 * call: it reads the schedule and writes two system_settings rows.
 *
 *   ads.route_areas.last     the full record of the latest run
 *   ads.route_areas.history  the last HISTORY_MAX compact entries, newest last, one per cron occurrence (`tick`). An
 *                            entry keeps every number of the room test. A ZIP list is kept only where the areas do
 *                            not give it (a day whose ZIPs come from the technician's own territory).
 * Both rows are written in one transaction, so they always describe the same run.
 *
 * Room on a technician-day needs three things: he is staffed, he has a stop left under the gap rule's limit for that
 * weekday, and a new job fits. "Fits" has two bases, named in `room_basis`:
 *   route_check  a date after today that the hourly route check measured in the last ROUTE_CHECK_MAX_AGE_MIN minutes:
 *                at least one job fits one of its real openings, on the hour, with its drive (route_check_runs
 *                `slots`). Free time in pieces too short for a job does not count. The measure is used only while
 *                the day is as the route check saw it: the same number of stops for the technician, no stop row
 *                of that date changed since its run, and no unassigned work (the route check skips such a day). A
 *                booking or a move since then puts the day on `minutes`. So does a day where the two stop counts
 *                differ by their grouping (the route check counts one visit in two separate windows as two stops),
 *                and a technician with his own shift hours (the route check measures inside the default day).
 *   minutes      today, and a date the route check did not measure (no fresh run, or a day it skips): the open
 *                minutes of the day hold one more job with its drive (close-gaps SLOT_MIN). This is a daily total,
 *                so it is a ceiling: the route check does not measure today (its room depends on where the van is).
 *                The day is the technician's own shift where he has one (GATE_TECH_SHIFT_HOURS), else the default.
 *                The total does not take out technician time blocks or booked interviews; the route check does.
 * Work with no technician yet is held against every technician, in the stop count and in the minutes.
 *
 * Every input of the rule is in the record, so a run can be counted again from the rows: per technician-day the stops,
 * the stops left, the gap rule's limit, the shift minutes, the booked and drive minutes, the open minutes, the route
 * check's job count, and the areas with their stop counts; per date the unassigned work held against every route; and
 * `rule` (the run minute, the slot length, the shift, the limits, the service-line card, the technicians who are off
 * for a line, and the route check run the record read).
 *
 * A line (pest, lawn) follows the service-line card as the booking offer does (scheduling/line-technician.js): the
 * home technician when he works that date, can take the line and has room; else the gap technician by the same test;
 * else the home (or gap) technician who works but is full, with no ZIPs. With no card row, a line follows every
 * technician who works that date and can take the line (technician_capabilities: not `off`). With territory routing
 * live (GATE_TERRITORY_ROUTING), a territory line is decided ZIP by ZIP as booking decides it: the ZIP's territory
 * technician is the home and the card's other technician covers (line-technician.js withTerritory).
 *
 * A stop's ZIP is the visit's own service ZIP, else its linked property's, else the customer's.
 *
 * The staffed rule is the hourly route check's (day-replan/route-check.js staffed): the date is not a blackout date,
 * the technician is assignable and not absent, and a Sunday counts only when he has a booked stop that day (not an
 * unclaimed hold, not a windowless placeholder: route-check.js techsWithStops).
 * All dates are Eastern YYYY-MM-DD strings.
 */
const db = require('../../models/db');
const { etParts, etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');

const LAST_KEY = 'ads.route_areas.last';
const HISTORY_KEY = 'ads.route_areas.history';
const HISTORY_MAX = 120;

// The fill ad's planned hours (7:00 to 19:00 ET). Recorded, not enforced.
const AD_HOURS_START = 7;
const AD_HOURS_END = 19;
// A job slot is a 60-minute job plus its drive (close-gaps SLOT_MIN); the drive part is slotMin - JOB_MIN.
const JOB_MIN = 60;
// The hourly route check runs at :30 from 7:30 to 19:30 ET. A run older than this is not used: 150 minutes covers the
// newest run plus one missed hour.
const ROUTE_CHECK_MAX_AGE_MIN = 150;
// The two lines the ads follow: the record's name -> the service-line card's category.
const LINES = Object.freeze({ pest: 'general', lawn: 'lawn' });
// Core Corridor 32-ZIP service areas for Tech #2 pest route fill (owner 2026-11-29).
const CORE_CORRIDOR_AREAS = Object.freeze(['bradenton_west', 'north_river', 'ranch', 'sarasota', 'university']);
const DEFAULT_ROUTE_FILL_WORKDAYS = Object.freeze([1, 2, 3, 4]);

// Weekday of an ET calendar-date string (0 = Sunday). Noon UTC keeps the date's own weekday whatever the zone or DST.
const weekdayOf = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const addYmdDays = (ymd, days) => {
  const dt = new Date(`${ymd}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
};
const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);
const uniqSorted = (list) => [...new Set(list)].sort();
const idOf = (value) => (value === null || value === undefined ? null : String(value));

/** The gap rule's per-technician stop limit for a date's weekday. */
function limitFor(date, limits) {
  const day = weekdayOf(date);
  if (day === 6) return limits.saturday_limit;
  if (day === 0) return limits.sunday_limit;
  return limits.weekday_limit;
}

/** Why a technician does not work a date (null = staffed): the route check's staffed rule, with the reason. */
function closedReason(input, techId, date, bookedCount) {
  if (input.blackout.has(date)) return 'closed';
  if (input.absent.has(`${techId}:${date}`)) return 'absent';
  if (weekdayOf(date) === 0 && bookedCount === 0) return 'sunday_no_stops';
  return null;
}

// The minutes a stop still needs: its not-completed services only (a visit with one service done keeps the rest).
const minutesLeftOf = (stop) => (stop.minutesLeft === undefined ? stop.minutes : stop.minutesLeft);

/** The technician's own shift that date (GATE_TECH_SHIFT_HOURS: his set hours, or today from his clock-in), else the default. */
const shiftOf = (input, techId, date) => (input.techShifts || {})[`${techId}:${date}`] || input.shift;

/** Minutes left in the shift: all of it for a later date, the part after now (and the start) for today. */
function shiftMinutes(input, techId, date) {
  const { startMinutes, endMinutes } = shiftOf(input, techId, date);
  if (date !== input.dates[0]) return Math.max(0, endMinutes - startMinutes);
  return Math.max(0, endMinutes - Math.max(startMinutes, input.nowMin));
}

/** Per date: the work with no technician. Not-done work is held against every route. */
function unassignedByDate(input) {
  return input.dates.map((date) => {
    const rows = input.stops.filter((s) => idOf(s.technicianId) === null && s.date === date);
    const left = rows.filter((s) => !s.done);
    return {
      date,
      stops: rows.length,
      minutes: sum(rows, (s) => s.minutes),
      stops_left: left.length,
      minutes_left: sum(left, minutesLeftOf),
    };
  });
}

/** The territory lookups: zip -> area, area -> its sorted ZIPs, and zip -> its territory technician (or null). */
function territoryMaps(territory) {
  const areaOfZip = new Map();
  const zipsOfArea = new Map();
  const ownerOfZip = new Map();
  for (const row of territory || []) {
    if (!row || !row.zip || !row.area) continue;
    areaOfZip.set(String(row.zip), row.area);
    ownerOfZip.set(String(row.zip), idOf(row.technicianId));
    if (!zipsOfArea.has(row.area)) zipsOfArea.set(row.area, []);
    zipsOfArea.get(row.area).push(String(row.zip));
  }
  for (const [area, zips] of zipsOfArea) zipsOfArea.set(area, uniqSorted(zips));
  return { areaOfZip, zipsOfArea, ownerOfZip };
}

/** A technician's stops on a date counted by area: { areas, unmapped }. Sorted by area key. */
function areasOfStops(stops, areaOfZip) {
  const byArea = new Map();
  let unmapped = 0;
  for (const stop of stops) {
    const area = stop.zip ? areaOfZip.get(String(stop.zip)) : null;
    if (!area) { unmapped += 1; continue; }
    const entry = byArea.get(area) || { area, stops: 0, stops_left: 0 };
    entry.stops += 1;
    if (!stop.done) entry.stops_left += 1;
    byArea.set(area, entry);
  }
  return { areas: [...byArea.values()].sort((a, b) => (a.area < b.area ? -1 : a.area > b.area ? 1 : 0)), unmapped };
}

/** The ZIPs of a technician-day by the list rule: { zips, zip_source, zip_reason }. */
function zipRule({ staffed, room, stopCount, areas, techId }, maps, territory) {
  const none = (reason) => ({ zips: [], zip_source: null, zip_reason: reason });
  if (!staffed) return none('not_staffed');
  if (!room) return none('full');
  if (stopCount === 0) {
    const own = uniqSorted((territory || []).filter((t) => idOf(t.technicianId) === techId && t.zip).map((t) => String(t.zip)));
    return own.length ? { zips: own, zip_source: 'territory', zip_reason: null } : none('empty_day_no_territory');
  }
  if (!areas.length) return none('no_mapped_stops');
  const zips = uniqSorted(areas.flatMap((a) => maps.zipsOfArea.get(a.area) || []));
  return { zips, zip_source: 'stops', zip_reason: null };
}

/** One technician on one date. */
function techDay(input, ctx, techId, date) {
  const mine = input.stops.filter((s) => idOf(s.technicianId) === techId && s.date === date);
  const left = mine.filter((s) => !s.done);
  const unassigned = ctx.unassigned.get(date);
  // A stop with no `booked` field counts as booked; the loader sets it false for a hold or a placeholder.
  const reason = closedReason(input, techId, date, mine.filter((s) => s.booked !== false).length);
  const staffed = reason === null;
  const limit = limitFor(date, input.limits);
  const shiftMin = shiftMinutes(input, techId, date);
  const bookedMin = sum(left, minutesLeftOf) + unassigned.minutes_left;
  const driveMin = (input.slotMin - JOB_MIN) * (left.length + unassigned.stops_left);
  const openMin = Math.max(0, shiftMin - bookedMin - driveMin);
  // Unassigned work still to do takes a place on someone's route, so it counts against every technician's limit.
  const openStops = Math.max(0, limit - mine.length - unassigned.stops_left);
  // Room needs a stop left under the gap rule's limit for that weekday (the owner's setting, which the live 7-day
  // budget rule already follows) and a job that fits: one of the route check's real openings when it measured this
  // date, else the open minutes of the day. Every count is stored, so each test can be counted again alone.
  // The route check's measure holds only while the day is as it saw it. A booking since then (one more stop for him,
  // or work with no technician, which the route check itself skips) or a stop changed since then (booked, moved,
  // made longer: its row's change time is after the route check's run) puts the day back on the minute total. Any
  // technician's stop that date counts: while the occupancy check is tech-blind, one booking holds its time for
  // every technician, so another technician's new stop can take this one's opening.
  const seen = date === input.dates[0] ? undefined : ctx.routeDays.get(`${techId}:${date}`);
  const changedSince = input.stops.some((s) => s.date === date && s.changedAt && s.changedAt > ctx.routeAt);
  // The route check measures inside the default working day. A technician with his own shift hours stays on the
  // minute total, which uses them: an opening after his day ends is not his room.
  const ownShift = shiftOf(input, techId, date) !== input.shift;
  const measured = seen !== undefined && seen.stops === mine.length && unassigned.stops_left === 0 && !changedSince && !ownShift;
  const room = staffed && openStops >= 1 && (measured ? seen.slots >= 1 : openMin >= input.slotMin);
  const { areas, unmapped } = areasOfStops(mine, ctx.maps.areaOfZip);
  const zipPart = zipRule({ staffed, room, stopCount: mine.length, areas, techId }, ctx.maps, input.territory);
  return {
    date,
    staffed,
    reason,
    stops: mine.length,
    stops_left: left.length,
    limit,
    open_stops: openStops,
    shift_min: shiftMin,
    shift_source: shiftOf(input, techId, date).source || 'default',
    booked_min: bookedMin,
    drive_min: driveMin,
    open_min: openMin,
    room_basis: measured ? 'route_check' : 'minutes',
    route_slots: seen === undefined ? null : seen.slots,
    route_stops: seen === undefined ? null : seen.stops,
    room,
    areas,
    unmapped_stops: unmapped,
    ...zipPart,
  };
}

/**
 * Which technicians a line follows on a date. fitDays: technician id -> his day, for the technicians who work that
 * date and can take the line. With a card: the home technician with room, else the gap technician with room, else the
 * first of the two who works (full: the line follows him with no ZIPs), else nobody. With no card: every fit technician.
 */
function lineTechIds(entry, fitDays, techIds) {
  const home = idOf(entry?.homeId);
  const gap = idOf(entry?.gapId);
  if (!entry || (home === null && gap === null)) return techIds.filter((id) => fitDays.has(id));
  const order = [home, gap].filter((id) => id !== null && fitDays.has(id));
  const pick = order.find((id) => fitDays.get(id).room) ?? order[0];
  return pick === undefined ? [] : [pick];
}

/**
 * The card entry that decides one ZIP. With territory routing live, on a territory line, the ZIP's territory technician
 * is the home and the card's other technician covers (scheduling/line-technician.js withTerritory). A line with no
 * cover, another line, or a ZIP with no territory technician keeps the card as it is.
 */
function entryForZip(entry, ownerId, cardLine, input) {
  const { TERRITORY_LINES, coverTechnicianId } = require('../territory');
  if (input.territoryLive !== true || !ownerId || !TERRITORY_LINES.includes(cardLine)) return entry;
  const cover = idOf(coverTechnicianId(entry, ownerId));
  return cover ? { homeId: ownerId, gapId: cover } : entry;
}

/** One line on one date: the technicians it follows, their open minutes, and the line's ZIPs. */
function lineDay(input, ctx, cardLine, technicians, date) {
  const techIds = technicians.map((t) => t.id);
  const dayOf = (t) => t.days.find((d) => d.date === date);
  const fitDays = new Map(technicians
    .filter((t) => !ctx.lineOff.has(`${t.id}:${cardLine}`) && dayOf(t).staffed)
    .map((t) => [t.id, dayOf(t)]));
  const card = (input.lineCard || {})[cardLine];
  // ZIP by ZIP, with the ZIP's territory technician laid over the card: a ZIP is the line's when the technician the
  // line follows for that ZIP has it on his day.
  const picked = new Set();
  const zips = [];
  for (const zip of uniqSorted([...fitDays.values()].flatMap((d) => d.zips))) {
    const forZip = lineTechIds(entryForZip(card, ctx.maps.ownerOfZip.get(zip), cardLine, input), fitDays, techIds)
      .filter((id) => fitDays.get(id).zips.includes(zip));
    if (forZip.length) zips.push(zip);
    forZip.forEach((id) => picked.add(id));
  }
  // The line follows every technician a ZIP was picked for, and the card's own pick while he lists no ZIPs (a full
  // day). The card's pick whose every ZIP went to another technician (a territory) is not followed.
  const byCard = lineTechIds(card, fitDays, techIds);
  const ids = techIds.filter((id) => picked.has(id) || (byCard.includes(id) && fitDays.get(id).zips.length === 0));
  return {
    date,
    technician_ids: ids,
    open_min: sum(ids.map((id) => fitDays.get(id)).filter((d) => d.room), (d) => d.open_min),
    zips,
  };
}

/** One line's record: a day per date (technicians, open minutes, ZIPs) and the unions over both dates. */
function lineRecord(input, ctx, cardLine, technicians) {
  const days = input.dates.map((date) => lineDay(input, ctx, cardLine, technicians, date));
  const zips = uniqSorted(days.flatMap((d) => d.zips));
  return { card_line: cardLine, days, zips, areas: areasOfZips(zips, ctx.maps) };
}

function areasOfZips(zips, maps) {
  return uniqSorted(zips.map((z) => maps.areaOfZip.get(z)).filter(Boolean));
}

/**
 * Pure: the record of one run from its inputs (no db, no clock). See the module header and the plan page for the
 * rules. Every technician in techIds gets an entry for both dates, in techIds order; an id is compared as a string.
 */
function coreCorridorZips(territory) {
  return uniqSorted((territory || [])
    .filter((row) => row && row.zip && CORE_CORRIDOR_AREAS.includes(row.area))
    .map((row) => String(row.zip)));
}

/** Next `count` scheduled ET workdays from `todayEt` matching `workDays` (defaults to Mon–Thu). */
function nextLineWorkdays(todayEt, workDays = null, count = 4) {
  const valid = Array.isArray(workDays)
    ? workDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  const allowed = new Set(valid.length ? valid : DEFAULT_ROUTE_FILL_WORKDAYS);
  const dates = [];
  for (let offset = 0; offset < 28 && dates.length < count; offset += 1) {
    const ymd = addYmdDays(todayEt, offset);
    if (allowed.has(weekdayOf(ymd))) dates.push(ymd);
  }
  return dates;
}

function stopsForLineDay(stops, date, home) {
  return stops.filter((s) => s.date === date
    && (home == null || idOf(s.technicianId) === home || idOf(s.technicianId) === null));
}

function addDayOpenAreas(dayStops, maps, openAreas, openZips) {
  for (const entry of areasOfStops(dayStops, maps.areaOfZip).areas) {
    openAreas.add(entry.area);
    for (const zip of maps.zipsOfArea.get(entry.area) || []) openZips.add(zip);
  }
}

function fallbackCoreCorridor(territory, maps, openAreas, openZips) {
  for (const zip of coreCorridorZips(territory)) openZips.add(zip);
  for (const area of CORE_CORRIDOR_AREAS) {
    if ((maps.zipsOfArea.get(area) || []).length) openAreas.add(area);
  }
}

function isWindowDayStaffed(date, { home, eligible, staffedDates, absent, blackout }) {
  if (!eligible || blackout.has(date)) return false;
  if (staffedDates) return staffedDates.has(date);
  return !home || !absent.has(`${home}:${date}`);
}

/** Pure: 4-workday pest route-fill stop count and open-day ZIPs (reserving 1 callback slot/day). */
function evaluatePestRouteFillWindow({
  workdays = [],
  stops = [],
  territory = [],
  homeTechId = null,
  eligible = true,
  staffedDates = null,
  weekdayLimit = 12,
  absent = new Set(),
  blackout = new Set(),
} = {}) {
  const maps = territoryMaps(territory);
  const home = idOf(homeTechId);
  const dailyFillCap = Math.max(0, Number(weekdayLimit || 0) - 1);
  let weeklyStops = 0;
  let hasStaffedOpenDay = false;
  const openZips = new Set();
  const openAreas = new Set();
  for (const date of workdays) {
    const dayStops = stopsForLineDay(stops, date, home);
    weeklyStops += dayStops.length;
    if (!isWindowDayStaffed(date, { home, eligible, staffedDates, absent, blackout })) continue;
    if (dayStops.length >= dailyFillCap) continue;
    hasStaffedOpenDay = true;
    addDayOpenAreas(dayStops, maps, openAreas, openZips);
  }
  if (!openZips.size && hasStaffedOpenDay) {
    fallbackCoreCorridor(territory, maps, openAreas, openZips);
  }
  return {
    workdays,
    weekly_stops: weeklyStops,
    has_open_staffed_day: hasStaffedOpenDay,
    open_day_zips: [...openZips].sort(),
    open_day_areas: [...openAreas].sort(),
  };
}

async function loadEligibleGeneralTechs(conn, homeId, lineOff) {
  const { applyAssignable, isAssignable } = require('../technician-eligibility');
  const { stateOf } = require('../technician-capabilities');
  if (homeId) {
    const row = await conn('technicians').where({ id: homeId }).first('id', 'employment_status', 'field_dispatchable', 'work_days');
    const cap = await conn('technician_capabilities').where({ technician_id: homeId, service_category: 'general' })
      .first('capability_level', 'active');
    if (!isAssignable(row) || stateOf(cap || null) === 'off' || lineOff.has(`${homeId}:general`)) {
      return { eligibleTechs: [], workDays: null };
    }
    const workDays = Array.isArray(row.work_days) && row.work_days.length ? row.work_days : null;
    return { eligibleTechs: [row], workDays };
  }
  const allAssignable = await applyAssignable(conn('technicians'))
    .select('technicians.id', 'technicians.employment_status', 'technicians.field_dispatchable', 'technicians.work_days');
  const caps = allAssignable.length
    ? await conn('technician_capabilities').whereIn('technician_id', allAssignable.map((t) => t.id))
      .where({ service_category: 'general' }).select('technician_id', 'capability_level', 'active')
    : [];
  const capOff = new Set(caps.filter((c) => stateOf(c) === 'off').map((c) => String(c.technician_id)));
  const eligibleTechs = allAssignable.filter((t) => !capOff.has(String(t.id)) && !lineOff.has(`${t.id}:general`));
  return { eligibleTechs, workDays: null };
}

/** Reads the 4-workday pest route-fill window used by two-phase Route Fill (route-fill.js). */
async function loadPestRouteFillWindow(conn, now, record) {
  const { getBlackoutDates } = require('../scheduling/blackout-dates');
  const { isOffDay, absentTechDays } = require('../technician-eligibility');
  const homeId = idOf(record?.rule?.line_card?.general?.homeId);
  const lineOff = new Set(record?.rule?.line_off || []);
  const { eligibleTechs, workDays } = await loadEligibleGeneralTechs(conn, homeId, lineOff);
  const todayEt = record?.dates?.[0] || etDateString(now);
  const workdays = nextLineWorkdays(todayEt, workDays, 4);
  const from = workdays[0];
  const to = workdays[workdays.length - 1];
  const blackout = await getBlackoutDates(from, to, conn, { strict: true });
  const eligibleIds = eligibleTechs.map((t) => String(t.id));
  const absent = eligibleIds.length
    ? await absentTechDays(conn, { dateFrom: from, dateTo: to, technicianIds: eligibleIds })
    : new Set();
  const staffedDates = new Set(workdays.filter((date) => eligibleTechs.some((t) => !absent.has(`${t.id}:${date}`) && !isOffDay(t, date))));
  const stops = await readStops(conn, [from, to]);
  const territory = (await conn('territory_zips').select('zip', 'area', 'technician_id'))
    .map((r) => ({ zip: r.zip, area: r.area, technicianId: idOf(r.technician_id) }));
  const weekdayLimit = record?.rule?.limits?.weekday_limit ?? 12;
  return evaluatePestRouteFillWindow({
    workdays,
    stops,
    territory,
    homeTechId: homeId,
    eligible: eligibleTechs.length > 0,
    staffedDates,
    weekdayLimit,
    absent,
    blackout,
  });
}

function buildRouteAreas(input) {
  const techIds = (input.techIds || []).map(String);
  const ctx = {
    maps: territoryMaps(input.territory),
    unassigned: new Map(unassignedByDate(input).map((u) => [u.date, u])),
    // `<technician>:<card line>` for a technician who is off for that line.
    lineOff: new Set(input.lineOff || []),
    // The route check's run time (ISO, so it compares as text with a stop's change time); '' when there is none.
    routeAt: input.routeCheck?.at || '',
    // `<technician>:<date>` -> what the route check measured (the jobs that fit, the stops it saw); only the
    // tech-days it measured.
    routeDays: new Map((input.routeCheck?.days || [])
      .filter((d) => !d.skip && Number.isFinite(d.slots))
      .map((d) => [`${idOf(d.technicianId)}:${d.date}`, { slots: d.slots, stops: Number.isFinite(d.stops) ? d.stops : null }])),
  };
  const technicians = techIds.map((id) => ({ id, days: input.dates.map((date) => techDay(input, ctx, id, date)) }));
  const lines = {};
  for (const [name, cardLine] of Object.entries(LINES)) lines[name] = lineRecord(input, ctx, cardLine, technicians);
  const zips = uniqSorted(Object.values(lines).flatMap((l) => l.zips));
  const hourEt = Math.floor(input.nowMin / 60);
  return {
    at: input.at,
    // The cron occurrence this run belongs to (ET date + hour): the history keeps one entry per tick.
    tick: `${input.dates[0]}T${String(hourEt).padStart(2, '0')}`,
    dates: input.dates,
    hour_et: hourEt,
    in_ad_hours: hourEt >= AD_HOURS_START && hourEt < AD_HOURS_END,
    rule: {
      now_min: input.nowMin,
      slot_min: input.slotMin,
      shift: { startMinutes: input.shift.startMinutes, endMinutes: input.shift.endMinutes },
      limits: input.limits,
      line_card: input.lineCard || {},
      line_off: uniqSorted([...ctx.lineOff]),
      territory_live: input.territoryLive === true,
      route_check_at: input.routeCheck?.at || null,
    },
    unassigned: [...ctx.unassigned.values()],
    technicians,
    lines,
    zips,
    core_corridor_zips: coreCorridorZips(input.territory),
    areas: areasOfZips(zips, ctx.maps),
  };
}

// One physical stop: the gap rule's identity (budget-manager GAP_STOPS_SQL). A visit_id group is one stop; with no
// visit_id, the same customer + same window_start (NULL for a windowless placeholder) is one stop. A stop is one
// technician's, so the technician is part of the group. A live hold with no customer yet (slot-reservation) holds its
// own time, so each is its own stop here: without the row id its key would be NULL and every such hold of a
// technician-day would fold into one.
const STOP_KEY_SQL = `CASE
  WHEN ss.visit_id IS NOT NULL THEN 'v:' || ss.visit_id::text
  ELSE 'c:' || COALESCE(ss.customer_id::text, 'hold:' || ss.id::text) || ':' || COALESCE(ss.window_start::text, '')
END`;

// A booked stop, as the route check counts one for a Sunday (route-check.js bookedStop + dispatchKeeps): not an
// unclaimed hold (no customer yet, a live expiry), and a row dispatch keeps (a window start, a time window, or work
// done or under way). A hold and a placeholder still hold their time; they only do not staff a Sunday.
const BOOKED_STOP_SQL = `(ss.customer_id IS NOT NULL OR ss.reservation_expires_at IS NULL)
  AND (ss.window_start IS NOT NULL OR COALESCE(ss.time_window, '') <> '' OR ss.status IN ('completed', 'en_route', 'on_site'))`;

// A service's minutes. A stored 0 is a missing estimate, as scheduling occupancy reads it (occupancy.js).
const DURATION_SQL = `COALESCE(NULLIF(ss.estimated_duration_minutes, 0), NULLIF(sv.default_duration_minutes, 0), ${JOB_MIN})`;

/**
 * The physical stops of the two dates, one row each. Rows: not cancelled, skipped, no-show or rescheduled, and a booked
 * visit or a live hold as occupancy counts them (reservation-occupancy bookedVisitOrLiveHold): a customer-linked visit
 * counts even when it keeps its old hold time; an unclaimed hold counts until it expires.
 */
async function readStops(conn, dates) {
  const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
  const { normalizeZip } = require('../territory');
  const marks = NOT_A_ROUTE_STOP_STATUSES.map(() => '?').join(', ');
  const result = await conn.raw(`
    SELECT ss.technician_id::text AS technician_id,
      ss.scheduled_date::text AS day,
      LEFT(COALESCE(MIN(NULLIF(TRIM(ss.service_address_zip), '')), MIN(NULLIF(TRIM(cp.zip), '')), MIN(NULLIF(TRIM(c.zip), ''))), 5) AS zip,
      SUM(${DURATION_SQL})::int AS minutes,
      COALESCE(SUM(${DURATION_SQL}) FILTER (WHERE ss.status <> 'completed'), 0)::int AS minutes_left,
      bool_and(ss.status = 'completed') AS done,
      bool_or(${BOOKED_STOP_SQL}) AS booked,
      GREATEST(MAX(ss.updated_at), MAX(ss.created_at)) AS changed_at
    FROM scheduled_services ss
    LEFT JOIN customers c ON c.id = ss.customer_id
    LEFT JOIN customer_properties cp ON cp.id = ss.property_id AND cp.customer_id = ss.customer_id
    LEFT JOIN services sv ON sv.id = ss.service_id
    WHERE ss.scheduled_date BETWEEN ?::date AND ?::date
      AND ss.status NOT IN (${marks})
      AND (ss.reservation_expires_at IS NULL OR ss.customer_id IS NOT NULL OR ss.reservation_expires_at > now())
    GROUP BY ss.technician_id, ss.scheduled_date, ${STOP_KEY_SQL}`,
  [dates[0], dates[dates.length - 1], ...NOT_A_ROUTE_STOP_STATUSES]);
  return (result.rows || []).map((r) => ({
    technicianId: r.technician_id || null,
    date: dateOnlyString(r.day),
    zip: normalizeZip(r.zip),
    minutes: parseInt(r.minutes, 10) || 0,
    minutesLeft: parseInt(r.minutes_left, 10) || 0,
    done: r.done === true,
    booked: r.booked === true,
    changedAt: r.changed_at ? new Date(r.changed_at).toISOString() : null,
  }));
}

/** The service-line card for the two lines: { general, lawn } -> { homeId, gapId } or null. A gap equal to the home counts once. */
async function readLineCard(conn) {
  const rows = await conn('service_line_techs')
    .whereIn('service_category', Object.values(LINES))
    .select('service_category', 'home_technician_id', 'gap_technician_id');
  const card = {};
  for (const line of Object.values(LINES)) {
    const row = rows.find((r) => r.service_category === line);
    const homeId = idOf(row?.home_technician_id);
    const gapId = idOf(row?.gap_technician_id);
    card[line] = row && (homeId || gapId) ? { homeId, gapId: gapId === homeId ? null : gapId } : null;
  }
  return card;
}

/** `<technician>:<card line>` for each technician who is off for one of the two lines (technician_capabilities). */
async function readLineOff(conn, techIds) {
  if (!techIds.length) return [];
  const { stateOf } = require('../technician-capabilities');
  const rows = await conn('technician_capabilities')
    .whereIn('technician_id', techIds)
    .whereIn('service_category', Object.values(LINES))
    .select('technician_id', 'service_category', 'capability_level', 'active');
  return uniqSorted(rows.filter((r) => stateOf(r) === 'off').map((r) => `${r.technician_id}:${r.service_category}`));
}

/**
 * The newest hourly route check of today, when it is at most ROUTE_CHECK_MAX_AGE_MIN old: { at, days: [{ date,
 * technicianId, slots, stops, skip }] }, else null. It measures the dates after today (route-check.js), one entry per
 * technician-day: `slots` = the jobs that fit its real openings, `skip` = why it could not measure the day.
 */
async function readRouteCheck(conn, now, today) {
  const row = await conn('route_check_runs')
    .where({ service_date: today })
    .whereIn('status', ['completed', 'completed_with_errors'])
    .orderBy('run_at', 'desc')
    .first('run_at', 'days');
  if (!row) return null;
  const at = new Date(row.run_at);
  const ageMin = (now.getTime() - at.getTime()) / 60000;
  if (!(ageMin >= 0 && ageMin <= ROUTE_CHECK_MAX_AGE_MIN)) return null;
  let days = row.days;
  try { days = typeof days === 'string' ? JSON.parse(days) : days; } catch { days = []; }
  return {
    at: at.toISOString(),
    days: (Array.isArray(days) ? days : []).filter((d) => d && d.date && d.technician_id).map((d) => ({
      date: dateOnlyString(d.date),
      technicianId: String(d.technician_id),
      slots: d.skip ? null : Number(d.slots),
      stops: Number.isFinite(Number(d.stops)) ? Number(d.stops) : null,
      skip: d.skip || null,
    })),
  };
}

/**
 * Each technician's own shift on the two dates, where he has one (technician-eligibility loadTechShifts: off, or no
 * set hours, gives none): `<technician>:<date>` -> { startMinutes, endMinutes, source: 'roster' | 'clock_in' }.
 */
async function readTechShifts(conn, techIds, dates, now) {
  const { loadTechShifts } = require('../technician-eligibility');
  if (!techIds.length || typeof loadTechShifts !== 'function') return {};
  const lookup = await loadTechShifts(conn, { technicianIds: techIds, now });
  const shifts = {};
  for (const id of techIds) {
    for (const date of dates) {
      const shift = typeof lookup === 'function' ? lookup(id, date) : null;
      if (shift) shifts[`${id}:${date}`] = { startMinutes: shift.startMin, endMinutes: shift.endMin, source: shift.source };
    }
  }
  return shifts;
}

/** The staffed rule's reads: blackout dates, assignable technicians and absences (the route check's eligibility). */
async function readEligibility(conn, dates) {
  const { getBlackoutDates } = require('../scheduling/blackout-dates');
  const { applyAssignable, absentTechDays } = require('../technician-eligibility');
  const from = dates[0];
  const to = dates[dates.length - 1];
  const blackout = await getBlackoutDates(from, to, conn, { strict: true });
  const techs = await applyAssignable(conn('technicians')).select('technicians.id');
  const techIds = techs.map((t) => String(t.id)).sort();
  const absent = techIds.length ? await absentTechDays(conn, { dateFrom: from, dateTo: to, technicianIds: techIds }) : new Set();
  return { blackout, techIds, absent };
}

// GATE_TERRITORY_ROUTING, read on the gates module at call time: a missing reader reads as off (line-technician.js).
function territoryRoutingOn() {
  const featureGates = require('../../config/feature-gates');
  return typeof featureGates.territoryRoutingLive === 'function' && featureGates.territoryRoutingLive() === true;
}

/** The reads of one run: the input of buildRouteAreas. Plain reads, no snapshot. */
async function loadRouteAreasInput(conn, now) {
  const { normalizeGapSettings } = require('./budget-manager');
  const { SHIFT } = require('../scheduling/policy');
  const { SLOT_MIN } = require('../day-replan/close-gaps');
  const dates = [etDateString(now), etDateString(addETDays(now, 1))];
  const parts = etParts(now);
  const elig = await readEligibility(conn, dates);
  const territory = (await conn('territory_zips').select('zip', 'area', 'technician_id'))
    .map((r) => ({ zip: r.zip, area: r.area, technicianId: idOf(r.technician_id) }));
  const targets = await conn('ad_targets').first();
  return {
    at: now.toISOString(),
    dates,
    nowMin: parts.hour * 60 + parts.minute,
    techIds: elig.techIds,
    absent: elig.absent,
    blackout: elig.blackout,
    stops: await readStops(conn, dates),
    territory,
    lineCard: await readLineCard(conn),
    lineOff: await readLineOff(conn, elig.techIds),
    routeCheck: await readRouteCheck(conn, now, dates[0]),
    territoryLive: territoryRoutingOn(),
    limits: normalizeGapSettings(targets?.metadata),
    shift: { startMinutes: SHIFT.startMinutes, endMinutes: SHIFT.endMinutes },
    techShifts: await readTechShifts(conn, elig.techIds, dates, now),
    slotMin: SLOT_MIN,
  };
}

/**
 * A line's compact history part: its area keys, its open minutes (both dates), and the technicians it followed each
 * date. keepZips (territory routing live): each date keeps the line's ZIP list, because a line decided ZIP by ZIP can
 * hold part of an area, which the area key cannot say.
 */
const compactLine = (line, keepZips) => ({
  areas: line.areas,
  open_min: sum(line.days, (d) => d.open_min),
  days: line.days.map((d) => ({
    date: d.date, technician_ids: d.technician_ids, open_min: d.open_min, ...(keepZips ? { zips: d.zips } : {}),
  })),
});

/**
 * A history entry: the record without the ZIP lists that follow from the areas (territory_zips). A day whose ZIPs
 * come from the technician's own territory keeps its list: those can be part of an area, which the area key cannot say.
 * It keeps every number of the room test (the rule's numbers, the unassigned work, each day's counts), so a past
 * result can be counted again after the latest record is overwritten or a limit is edited.
 */
function compactEntry(record) {
  const {
    now_min: nowMin, slot_min: slotMin, shift, limits, line_off: lineOff, territory_live: territoryLive, route_check_at: routeCheckAt,
  } = record.rule;
  return {
    at: record.at,
    tick: record.tick,
    hour_et: record.hour_et,
    rule: {
      now_min: nowMin,
      slot_min: slotMin,
      shift,
      limits: { weekday_limit: limits.weekday_limit, saturday_limit: limits.saturday_limit, sunday_limit: limits.sunday_limit },
      line_off: lineOff,
      territory_live: territoryLive,
      route_check_at: routeCheckAt,
    },
    unassigned: record.unassigned.map((u) => ({ date: u.date, stops_left: u.stops_left, minutes_left: u.minutes_left })),
    lines: { pest: compactLine(record.lines.pest, territoryLive), lawn: compactLine(record.lines.lawn, territoryLive) },
    techs: record.technicians.map((t) => ({
      id: t.id,
      days: t.days.map((d) => ({
        date: d.date,
        staffed: d.staffed,
        reason: d.reason,
        room: d.room,
        room_basis: d.room_basis,
        route_slots: d.route_slots,
        route_stops: d.route_stops,
        stops: d.stops,
        stops_left: d.stops_left,
        limit: d.limit,
        open_stops: d.open_stops,
        shift_min: d.shift_min,
        shift_source: d.shift_source,
        booked_min: d.booked_min,
        drive_min: d.drive_min,
        open_min: d.open_min,
        areas: Object.fromEntries(d.areas.map((a) => [a.area, a.stops])),
        zip_source: d.zip_source,
        ...(d.zip_source === 'territory' ? { zips: d.zips } : {}),
      })),
    })),
  };
}

/** The stored history as an array; a corrupt or non-array value starts a new one (as recordGapRun does). */
function parseHistory(stored) {
  let history = [];
  try { history = JSON.parse(stored || '[]'); } catch { history = []; }
  return Array.isArray(history) ? history : [];
}

/**
 * Loads, builds and saves one record: system_settings 'ads.route_areas.last' and 'ads.route_areas.history' (last 120),
 * in one transaction.
 * Reads and writes only: no budget, campaign, visit or message changes and no Google Ads call. Returns the record.
 */
async function recordRouteAreas({ now = new Date(), conn = db } = {}) {
  const record = buildRouteAreas(await loadRouteAreasInput(conn, now));
  // One transaction: the latest record and the history always describe the same run. One entry per tick: a second
  // run of the same cron occurrence (two instances during a deploy) replaces the first instead of counting twice.
  await conn.transaction(async (trx) => {
    const prior = await trx('system_settings').where({ key: HISTORY_KEY }).first();
    const kept = parseHistory(prior?.value).filter((entry) => !entry || entry.tick !== record.tick);
    const history = [...kept, compactEntry(record)].slice(-HISTORY_MAX);
    const upsert = (key, value, description) => trx('system_settings')
      .insert({ key, value, category: 'ads', description })
      .onConflict('key')
      .merge({ value, updated_at: now });
    await upsert(LAST_KEY, JSON.stringify(record), 'Latest ads route-areas record (shadow)');
    await upsert(HISTORY_KEY, JSON.stringify(history), `Recent ads route-areas records (last ${HISTORY_MAX})`);
  });
  return record;
}

module.exports = {
  LAST_KEY,
  HISTORY_KEY,
  HISTORY_MAX,
  LINES,
  CORE_CORRIDOR_AREAS,
  DEFAULT_ROUTE_FILL_WORKDAYS,
  coreCorridorZips,
  nextLineWorkdays,
  evaluatePestRouteFillWindow,
  loadPestRouteFillWindow,
  buildRouteAreas,
  loadRouteAreasInput,
  recordRouteAreas,
  _internals: { compactEntry, parseHistory, zipRule, lineTechIds, limitFor },
};
