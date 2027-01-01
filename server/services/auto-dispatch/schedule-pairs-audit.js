'use strict';

/**
 * Two lists for the nightly audit email (owner 2026-12-30, "Yes, fix the old pairs"): hours of one technician that hold
 * two or more customers, with who put each visit there, and homes with two visits on days close together. Read-only.
 * A shared hour is information. It is a fault only when a night tool put a visit into a taken hour after the
 * one-customer-an-hour rule (#10902).
 */
const logger = require('../logger');
const { heldSqlGuard } = require('../visit-hold');
const { isReService } = require('../re-service');
const { etDateString, addETDays, formatETTime, parseETDateTime } = require('../../utils/datetime-et');
const { diffDateOnlyDays } = require('../../utils/date-only');
const { toDateStr } = require('./dates');
const { withHomeKeys } = require('../day-replan/same-home');
const { classifyServiceCategory } = require('./service-category');
const { isPackageFollowupVisit } = require('./package-followup-guard');
const { fmtShortDate } = require('./nightly-audit-phase1');
const {
  CUSTOMER_INITIATORS, NIGHT_PLACERS, customerRequested, ownsSlot, startOf,
} = require('./eligibility');

const ONE_PER_HOUR_SINCE = new Date('2026-12-24T08:26:00-05:00');
const SPLIT_HORIZON_DAYS = 45;
const SPLIT_MAX_DAYS_APART = 14;
const SPLIT_MAX_LINES = 15;
const PLACED_BY = {
  night: 'night tool', office: 'office', technician: 'technician', customer: 'customer', person: 'saved by a person', other: 'another change', none: 'no record',
};
const STAFF_INITIATORS = { admin: 'office', admin_ib: 'office', admin_bulk: 'office', operator: 'office', tech: 'technician' };

const ms = (value) => (value ? new Date(value).getTime() : null);
const byId = (rows, key) => new Map(rows.map((r) => [String(r[key]), r]));
function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

// ------------------------------------------------------------ same-hour pairs

/** Each technician's clock hour with visits of two or more customers, from today on. The hold rule's own hour (sameHourVisits). */
function sharedHoursOf(scheduledStops, todayEt) {
  const timed = (scheduledStops || []).filter((s) => s.technician_id != null && s.customer_id != null
    && startOf(s.window_start) && toDateStr(s.scheduled_date) >= todayEt);
  const groups = groupBy(timed, (s) => `${toDateStr(s.scheduled_date)}|${startOf(s.window_start).slice(0, 2)}|${s.technician_id}`);
  return [...groups].filter(([, visits]) => new Set(visits.map((v) => String(v.customer_id))).size > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, visits]) => ({ date: key.slice(0, 10), hour: key.slice(11, 13), tech: visits[0].tech || 'Tech', visits }));
}

function placerKind(initiator) {
  if (NIGHT_PLACERS.has(String(initiator))) return 'night';
  return CUSTOMER_INITIATORS.has(String(initiator)) ? 'customer' : (STAFF_INITIATORS[initiator] || 'other');
}

const clockTimes = (window) => (String(window || '').match(/\d{1,2}:\d{2}/g) || []).join('-');
// A longer or shorter visit at the same start. It can also have changed the technician, which the log does not say, so the
// visit reads as saved by a person then, as the hold rule reads it (eligibility.js wasSavedByPerson).
const isLengthEdit = (r) => toDateStr(r.original_date) === toDateStr(r.new_date) && Boolean(r.new_window)
  && startOf(r.original_window) === startOf(r.new_window) && clockTimes(r.original_window) !== clockTimes(r.new_window);

function loggedPlacement(visit, newest) {
  if (!newest) return { by: 'none', at: ms(visit.created_at) };
  // The visit left that slot by an edit with no log row: the office's, at an unknown time.
  if (!ownsSlot(newest, toDateStr(visit.scheduled_date), startOf(visit.window_start))) return { by: 'office', at: null };
  if (isLengthEdit(newest)) return { by: 'person', at: ms(newest.created_at) };
  return { by: customerRequested(newest) ? 'customer' : placerKind(newest.initiated_by), at: ms(newest.created_at) };
}

/**
 * A change the visit's own stamps show after its last logged move. A direct date edit stamps who made it. The edit form
 * stamps only the answer about the customer's time, and a customer who confirms the booked time leaves the same stamp, so
 * that one says "a person" and no more: a fault is never claimed on a guess.
 */
function stampedPlacement(stamp, since) {
  const dated = stamp?.date_exception === true ? ms(stamp.date_exception_at) : null;
  const saved = ms(stamp?.customer_asked_time_at);
  if (saved > since && saved > dated) return { by: 'person', at: saved };
  return dated > since ? { by: placerKind(stamp.date_exception_source), at: dated } : null;
}

// The run gave the visit another technician than it has now: a person changed it since, at an unknown time.
const technicianChangedSince = (visit, nightTech, since) => Boolean(nightTech?.new_technician_id)
  && String(nightTech.new_technician_id) !== String(visit.technician_id) && ms(nightTech.created_at) >= since;

/** Who put the visit in the hour it holds now: { by: a PLACED_BY key, at: ms or null when unknown }. */
function placementOf(visit, { moves = [], stamp, techPick, nightTech }) {
  const [newest] = moves;
  const placed = stampedPlacement(stamp, ms((newest || visit).created_at)) || loggedPlacement(visit, newest);
  if (placed.at == null) return placed;
  const pickedAt = ms(techPick?.created_at);
  if (pickedAt > placed.at) return { by: 'office', at: pickedAt };
  if (placed.by === 'night' && technicianChangedSince(visit, nightTech, placed.at)) return { by: 'office', at: null };
  return placed;
}

// A plan move also records the visits it left where they were.
const slotChanged = ({ before, after }) => toDateStr(before?.scheduled_date) !== toDateStr(after?.scheduled_date)
  || startOf(before?.window_start) !== startOf(after?.window_start) || before?.technician_id !== after?.technician_id;
const windowText = (slot) => (slot?.window_start ? `${slot.window_start}-${slot.window_end}` : null);

/** Every move of the visits, newest first. A plan move logs only its first visit; the later ones are in series_moves.rows. One
 * customer's id keeps the read to that customer's plans. */
async function loadMoves(conn, ids, customerId = null) {
  const logged = await conn('reschedule_log').whereIn('scheduled_service_id', ids).whereNotNull('new_date')
    .select('scheduled_service_id', 'created_at', 'initiated_by', 'reason_code', 'original_date', 'new_date', 'original_window', 'new_window',
      'occurrence_technician_id', 'occurrence_property_id');
  const plans = conn('series_moves as m').joinRaw('CROSS JOIN LATERAL jsonb_array_elements(m.rows) AS r(visit)')
    .where('m.status', 'committed').whereIn(conn.raw("r.visit->>'id'"), ids)
    .select('m.created_at', 'm.initiated_by', 'm.reason_code', 'r.visit');
  if (customerId) plans.where('m.customer_id', customerId);
  const series = await plans;
  const seriesMoves = series.filter((r) => slotChanged(r.visit)).map(({ visit: { id, before, after }, ...move }) => ({
    ...move, scheduled_service_id: id, original_date: before?.scheduled_date, new_date: after?.scheduled_date,
    original_window: windowText(before), new_window: windowText(after), occurrence_technician_id: before?.technician_id,
  }));
  return [...logged, ...seriesMoves].sort((a, b) => ms(b.created_at) - ms(a.created_at));
}

async function loadPlacements(conn, visits) {
  const ids = visits.map((v) => String(v.id));
  const moves = await loadMoves(conn, ids);
  const stamps = byId(await conn('scheduled_services').whereIn('id', ids)
    .select('id', 'date_exception', 'date_exception_at', 'date_exception_source', 'customer_asked_time_at'), 'id');
  // Oldest first, so the newest row of a visit is the one its map entry keeps.
  const techPicks = byId(await conn('audit_log').where({ resource_type: 'scheduled_service', action: 'dispatch.technician_assigned' })
    .whereIn('resource_id', ids).orderBy('created_at', 'asc').select('resource_id', 'created_at'), 'resource_id');
  // Only the auto-dispatch run's own moves record a technician here.
  const nightTechs = byId(await conn('auto_dispatch_audit_logs').where({ action: 'changed' })
    .whereIn('scheduled_service_id', ids).orderBy('created_at', 'asc').select('scheduled_service_id', 'new_technician_id', 'created_at'), 'scheduled_service_id');
  const movesById = groupBy(moves, (r) => String(r.scheduled_service_id));
  return new Map(visits.map((v) => {
    const id = String(v.id);
    return [id, placementOf(v, { moves: movesById.get(id), stamp: stamps.get(id), techPick: techPicks.get(id), nightTech: nightTechs.get(id) })];
  }));
}

/** The shared hours with each visit's `placed`, null there when the history could not be read (never fails the audit). */
async function loadSharedHours(conn, scheduledStops, todayEt) {
  const hours = sharedHoursOf(scheduledStops, todayEt);
  if (!hours.length) return [];
  let placements = new Map();
  try {
    placements = await loadPlacements(conn, hours.flatMap((h) => h.visits));
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] shared hour history read failed (${err.code || err.name || 'error'})`);
  }
  return hours.map((h) => ({ ...h, visits: h.visits.map((v) => ({ ...v, placed: placements.get(String(v.id)) || null })) }));
}

const nameOf = (v) => String(v.customer_name || '').trim() || 'Unknown customer';
const serviceOf = (v) => v.service_type || 'Visit';
const hourLabel = (h) => `${fmtShortDate(h.date)}, ${formatETTime(parseETDateTime(`${h.date}T${h.hour}:00`)).replace(':00', '')} (${h.tech})`;

function placedLabel({ placed }) {
  if (!placed) return 'who placed it could not be read';
  const words = PLACED_BY[placed.by];
  return placed.by === 'none' || !placed.at ? words : `${words}, ${fmtShortDate(etDateString(new Date(placed.at)))}`;
}

const formatSharedHourLine = (h) => `${hourLabel(h)}: ${h.visits.map((v) => `${nameOf(v)}, ${serviceOf(v)} (${placedLabel(v)})`).join('; ')}.`;

// Another customer's visit was already in the hour when the night tool put this one there.
const nightPutInTakenHour = (visit, visits) => visit.placed?.by === 'night' && visit.placed.at >= ONE_PER_HOUR_SINCE.getTime()
  && visits.some((o) => String(o.customer_id) !== String(visit.customer_id) && o.placed?.at != null && o.placed.at <= visit.placed.at);

function buildSharedHourIssues(sharedHours) {
  return (sharedHours || []).flatMap((h) => {
    const put = h.visits.filter((v) => nightPutInTakenHour(v, h.visits));
    if (!put.length) return [];
    const names = (visits) => [...new Set(visits.map(nameOf))].join(' and ');
    return [{
      type: 'night_shared_hour', date: h.date, severity: 'high',
      text: `A night tool put ${names(put)} into an hour that already had another customer: ${formatSharedHourLine(h)}`,
    }];
  });
}

// ------------------------------------------------------------ split-day homes

const planOf = (v) => String(v.recurring_parent_id || v.id);
const isCallback = (v) => v.is_callback === true || isReService({ serviceKey: v.service_key_snapshot, serviceType: v.service_type });
const isIncludedFollowup = (v) => v.followup_included === true || isPackageFollowupVisit(v);
const followsUp = (a, b) => a.followup_source_service_id != null
  && [b.id, b.followup_source_service_id].some((id) => String(id) === String(a.followup_source_service_id));
// Mosquito sprays keep the label's 21 or 28 days (mosquito-rotation.js INTERVALS).
const isMosquito = (v) => classifyServiceCategory(v.service_type) === 'mosquito';

/** Visits that are on two days for a reason. Anything not clearly one of these is listed. */
function mustBeApart(a, b) {
  return [a, b].some((v) => isCallback(v) || isIncludedFollowup(v))
    || planOf(a) === planOf(b) || followsUp(a, b) || followsUp(b, a)
    || (isMosquito(a) && isMosquito(b));
}

// One home by the day re-plan's own rule. A visit whose address fits two homes is in none.
function homesOf(visits) {
  const keyed = withHomeKeys(visits.map((visit) => ({ visit })), visits.map((row) => [{ row }])).filter((k) => k.homeKey);
  return [...groupBy(keyed, (k) => k.homeKey).values()].map((home) => home.map((k) => k.visit));
}

function splitDaysOfHome(home) {
  const pairs = home.flatMap((a) => home.map((b) => ({ a, b, days: diffDateOnlyDays(a.scheduled_date, b.scheduled_date) })))
    .filter((p) => p.days >= 1 && p.days <= SPLIT_MAX_DAYS_APART && !mustBeApart(p.a, p.b));
  return [...groupBy(pairs, (p) => `${toDateStr(p.a.scheduled_date)}|${toDateStr(p.b.scheduled_date)}`).values()].map((group) => ({
    days: group[0].days, first: [...new Set(group.map((p) => p.a))], second: [...new Set(group.map((p) => p.b))],
  }));
}

/** One entry for each home and pair of days, fewest days apart first. */
function findSplitDays(visits) {
  return homesOf(visits).flatMap(splitDaysOfHome).sort((x, y) => x.days - y.days
    || toDateStr(x.first[0].scheduled_date).localeCompare(toDateStr(y.first[0].scheduled_date)) || nameOf(x.first[0]).localeCompare(nameOf(y.first[0])));
}

/** The split-day homes, or null when the read failed (never fails the audit). */
async function loadSplitDays(conn, nowDate) {
  try {
    const res = await conn.raw(`
      SELECT s.id, s.customer_id, s.property_id, s.scheduled_date, s.service_type, s.is_callback, s.followup_included,
             s.followup_source_service_id, s.recurring_parent_id, s.source_action, s.service_key_snapshot,
             s.service_address_line1, s.service_address_line2, s.service_address_city, s.service_address_zip,
             c.address_line1 AS customer_address_line1, c.address_line2 AS customer_address_line2,
             c.city AS customer_city, c.state AS customer_state, c.zip AS customer_zip,
             c.first_name || ' ' || c.last_name AS customer_name
      FROM scheduled_services s
      JOIN customers c ON c.id = s.customer_id
      WHERE s.scheduled_date BETWEEN ? AND ?
        AND s.status IN ('pending', 'confirmed')
        ${heldSqlGuard('s')}
      ORDER BY s.scheduled_date, s.window_start, s.id
    `, [etDateString(nowDate), etDateString(addETDays(nowDate, SPLIT_HORIZON_DAYS))]);
    return findSplitDays(res?.rows || []);
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] split-day homes read failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

function formatSplitDayLine({ days, first, second }) {
  const side = (visits) => `${[...new Set(visits.map(serviceOf))].join(' + ')} on ${fmtShortDate(visits[0].scheduled_date)}`;
  const city = first[0].service_address_city || first[0].customer_city;
  return `${nameOf(first[0])}${city ? ` (${city})` : ''}: ${side(first)} and ${side(second)}, ${days} ${days === 1 ? 'day' : 'days'} apart.`;
}

// ------------------------------------------------------------ email sections

/** The email's sections as [{ heading, lines }]; an empty list adds nothing. */
function pairSections({ sharedHours, splitDays }) {
  const sections = [];
  if (sharedHours?.length) {
    sections.push({ heading: `Two or More Customers in One Hour, Next 30 Days (${sharedHours.length})`, lines: sharedHours.map(formatSharedHourLine) });
  }
  const splitTitle = `Same Home on Two Days, Next ${SPLIT_HORIZON_DAYS} Days`;
  if (splitDays === null) sections.push({ heading: splitTitle, lines: ['The schedule could not be read.'] });
  if (splitDays?.length) {
    const capped = splitDays.length > SPLIT_MAX_LINES ? `, closest ${SPLIT_MAX_LINES} shown` : '';
    sections.push({ heading: `${splitTitle} (${splitDays.length}${capped})`, lines: splitDays.slice(0, SPLIT_MAX_LINES).map(formatSplitDayLine) });
  }
  return sections;
}

const pairsTextSection = (data) => pairSections(data).flatMap(({ heading, lines }) => ['', `${heading}:`, ...lines.map((l) => `- ${l}`)]);
const pairsHtmlSection = (data, esc) => pairSections(data)
  .flatMap(({ heading, lines }) => [`<h3>${esc(heading)}</h3>`, `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]);

module.exports = { loadMoves, loadSharedHours, loadSplitDays, findSplitDays, buildSharedHourIssues, pairsTextSection, pairsHtmlSection };
