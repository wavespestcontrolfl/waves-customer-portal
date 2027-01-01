'use strict';

/**
 * Quick Move for one customer's whole day (scope 'customer', GATE_QUICKMOVE_CUSTOMER_DAY, owner 2026-12-30 "Yes."): every
 * stop that customer still has that day moves together and the customer gets ONE moved text.
 *
 *  - Both or neither (owner 2026-12-30, linked visits): one transaction saves every stop, and one that cannot move takes the
 *    others back. A plan moves its later visits along, or stays and rings the office, as when one stop moves. The tapped stop
 *    books the picked time and the others move by the same number of minutes: order and spacing stay.
 *  - Never across customer_id. Left where they are: a finished stop, another stop already under way, one the office has not
 *    reviewed, and a job the office unlinked (linked-day-jobs.js). A day with an old grouped stop, a stop with no time or two
 *    stops of one plan does not get the choice, nor does a technician when a stop is someone else's.
 *  - The one text is the standard moved text about the first stop, in the words the day reminders use for several visits
 *    ("3 services", "first arrival", owner 2026-12-28), and its link opens the page that lists the new day (day-visits.js).
 *    When that page may not list the day (a service contact, an outside payer, an old grouped stop), each stop sends its own.
 *  - A second tap never texts twice: the sheet sends back the stops it showed, each move is pinned to that date and hour, and
 *    nothing moves when one does not match, its technician has started it or the office has unlinked it. The text goes out after the
 *    save.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, sameDayWindowElapsed, dateOnlyString, parseETDateTime } = require('../utils/datetime-et');

const DAY_MINUTES = 24 * 60;
const SINGLE_STOP_REASONS = ['customer_noshow', 'gate_locked', 'custom'];
const live = () => require('../config/feature-gates').quickMoveCustomerDayLive?.() === true;
const rainOut = () => require('./rain-out');

const clock = (value) => (value ? String(value).slice(0, 5) : null);
const minutesOf = (value) => (value ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)) : null);
const clockOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const refuse = (reason) => ({ ok: false, reason });

// The plan a visit belongs to. A one-time visit counts as its own.
const planOf = (row) => String(row.recurring_parent_id || row.id);
// The plan whose later visits a move of this stop may take along, with what decides whether it does (lawn-rounds.js
// quickMoveShiftsPlan), or null.
const movingPlan = (row) => (row.is_recurring ? [planOf(row), row.recurring_pattern, require('./lawn-rounds').roundsRegularDate(row)].join(' ') : null);

// Which home and service the sheet named.
const jobOf = (row) => [row.property_id, row.service_address_line1, row.service_address_line2, row.service_type].map((part) => part || '').join('|');

// The address the sheet names for a visit of the day (day-visits.js loadDayVisits): its own, its property's or the customer's.
const addressOf = (visit, customer) => {
  const { formatDigestAddress } = require('./same-day-reminder-digest');
  return formatDigestAddress(visit, visit) || formatDigestAddress(visit, customer) || null;
};

// What the sheet sends back to say which stops it showed, whose they were, where, and whose later visits could move too.
// `addresses`: the ones it named, which may come from the property or the customer.
const slotOf = (row, addresses) => ({
  id: String(row.id), customer: String(row.customer_id), date: dateOnlyString(row.scheduled_date), start: clock(row.window_start), end: clock(row.window_end), plan: movingPlan(row), job: jobOf(row), address: addresses.get(String(row.id)),
});
const sameSlots = (shown, { stops, addresses }) => Array.isArray(shown) && shown.length === stops.length
  && stops.map((row) => slotOf(row, addresses)).every((slot) => shown.some((s) => Object.keys(slot).every((key) => s?.[key] === slot[key])));

const notStarted = (v) => (!v.status || ['pending', 'confirmed'].includes(v.status))
  && !v.arrived_at && !['en_route', 'on_property', 'complete'].includes(v.track_state);

// The jobs of one day the office unlinked, also one that bills on its own anyway.
async function unlinkedJobs(conn, customerId, day) {
  const found = await require('./first-stop-run').linkedDay(conn, customerId, day);
  return new Set((found?.jobs || []).filter((job) => job.unlinked).map((job) => String(job.id)));
}

// May this caller move every one of these stops? The office may; a technician only their own, plans included.
function callerMayMove(rows, caller) {
  if (caller?.isAdmin) return true;
  if (!caller?.technicianId || rows.some((r) => String(r.technician_id) !== String(caller.technicianId))) return false;
  return !rows.some((r) => r.is_recurring) || require('./tech-move-series').mayMoveSeries({ techRole: 'technician', technicianId: caller.technicianId });
}

// `unfinished`: also the stops that stay. Moving a plan visit takes its plan's later ones along, and with it one that stays.
const canMoveTogether = (rows, unfinished) => rows.every((r) => r.window_start && r.window_end)
  && rows.every((r) => unfinished.every((other) => other.id === r.id || planOf(other) !== planOf(r)));

/**
 * The stops that would move with `service`, in driving order: { day, stops, others, staying, addresses }, or null when the
 * choice is not on offer. `others` = without the tapped stop; `staying` = how many unfinished ones do not move.
 * Throws on a failed read.
 */
async function offerFor(service, caller, conn = db) {
  if (!live() || !service?.customer_id) return null;
  const { loadDayVisits, toldToCustomer } = require('./day-visits');
  const day = dateOnlyString(service.scheduled_date);
  const own = (row) => String(row.id) === String(service.id);
  const visits = await loadDayVisits(conn, service.customer_id, day);
  if (!visits.some((v) => own(v) && v.status !== 'completed' && toldToCustomer(v)) || visits.some((v) => v.visit_id)) return null;
  const unlinked = await unlinkedJobs(conn, service.customer_id, day);
  if (unlinked.has(String(service.id))) return null;
  const going = visits.filter((v) => own(v) || (notStarted(v) && toldToCustomer(v) && !unlinked.has(String(v.id))));
  // Still this customer's, still that day: every pin below is taken from these rows.
  const unfinished = visits.filter((v) => v.status !== 'completed');
  const rows = await conn('scheduled_services').whereIn('id', unfinished.map((v) => v.id)).where({ customer_id: service.customer_id, scheduled_date: day });
  const stops = going.map((v) => rows.find((r) => String(r.id) === String(v.id))).filter(Boolean);
  if (stops.length < going.length || stops.length < 2 || !canMoveTogether(stops, rows) || !callerMayMove(stops, caller)) return null;
  const customer = await conn('customers').where({ id: service.customer_id }).first();
  return {
    day, stops, others: stops.filter((r) => !own(r)),
    staying: unfinished.length - stops.length,
    addresses: new Map(going.map((v) => [String(v.id), addressOf(v, customer)])),
  };
}

// May one text stand for these stops on the day they land on? It must carry the link to a page that may list that whole day.
async function oneTextOn(customerId, date, stops, conn = db) {
  if (!await rainOut().movedTextLinksDay()) return false;
  const { loadDayVisits, dayMayBeListed } = require('./day-visits');
  const customer = await conn('customers').where({ id: customerId }).first();
  return dayMayBeListed(customer, [...await loadDayVisits(conn, customerId, date), ...stops]);
}

/**
 * Pure: where each stop lands: Map id -> { start, end }, or null when they cannot keep their spacing: one would leave the
 * day, end before it starts, or start off the full hour (AGENTS.md; an old half-hour visit). The picked time comes from the
 * request, so it is held to the same, and only its hours and minutes are passed on. The tapped stop counts as it was read with
 * the others: `service` may be older.
 */
function landingsOf({ service: { id }, stops, target }) {
  const { bookedTarget } = rainOut();
  const service = stops.find((row) => String(row.id) === String(id));
  const from = dateOnlyString(service.scheduled_date);
  const date = String(target.date).split('T')[0];
  const booked = bookedTarget(service, { date, window: target.window }, from).window;
  const picked = { start: minutesOf(clock(booked.start)), end: minutesOf(clock(booked.end)) };
  if (clockOf(picked.start) !== clock(booked.start) || clockOf(picked.end) !== clock(booked.end)) return null;
  const shift = picked.start - minutesOf(clock(service.window_start));
  const landings = new Map();
  for (const row of stops) {
    const tapped = String(row.id) === String(service.id);
    const start = minutesOf(clock(row.window_start)) + shift;
    const end = tapped ? picked.end : minutesOf(clock(row.window_end)) + shift;
    if (!(start >= 0 && end > start && end < DAY_MINUTES) || start % 60) return null;
    landings.set(String(row.id), { start: clockOf(start), end: clockOf(end) });
  }
  return landings;
}

// Why these stops cannot all land there, or null. The sheet and the move ask the same question.
function landingProblem({ day, stops }, landings, date) {
  if (!landings || date < etDateString() || stops.some((row) => sameDayWindowElapsed(date, landings.get(String(row.id)).end))) return 'stops_do_not_fit';
  return date === day && clock(landings.get(String(stops[0].id)).start) === clock(stops[0].window_start) ? 'stops_do_not_move' : null;
}

// The stops outside their own technician's shift, one reader for each technician of the day: (target) => rows.
async function shiftReader(service, { stops, others, day }, office) {
  const landingsFor = ({ route, target }) => {
    const landings = landingsOf({ service, stops, target });
    const targetDate = String(target.date).split('T')[0];
    return { targetDate, isSameDay: targetDate === day, pushes: true, windows: route.map((row) => landings.get(String(row.id))) };
  };
  const technicians = [...new Set(others.map((row) => row.technician_id).filter(Boolean))];
  const readers = await Promise.all(technicians.map((id) => rainOut()
    .routeShiftRows({ ...service, technician_id: id }, others.filter((row) => row.technician_id === id), { office, landingsFor })));
  return (target) => readers.flatMap((read) => read(target).routeShiftConflicts || []);
}

// What the stops land on, each on its own technician's route. These stops move together, so they are no clash.
function conflictsOf(service, { stops }, landings, date, occupancy) {
  const excludeServiceIds = stops.map((row) => row.id);
  const found = stops.flatMap((row) => rainOut()
    .conflictsForTarget(occupancy, service.id, date, landings.get(String(row.id)), { excludeServiceIds, technicianId: row.technician_id }));
  return [...new Map(found.map((conflict) => [conflict.id, conflict])).values()];
}

// One time on the sheet: where each stop lands, what the landings overlap or put outside the shift, and how many texts go out.
async function answerFor(service, offer, target, { occupancy, shiftRows }) {
  const landings = landingsOf({ service, stops: offer.stops, target });
  const date = String(target.date).split('T')[0];
  if (landingProblem(offer, landings, date)) return { fits: false };
  const { quickMoveShiftsPlan } = require('./lawn-rounds');
  return {
    fits: true,
    stops: offer.stops.map((row) => ({
      id: row.id, address: offer.addresses.get(String(row.id)), service: row.service_type, movesPlan: quickMoveShiftsPlan(row, date), ...landings.get(String(row.id)),
    })),
    oneText: await oneTextOn(service.customer_id, date, offer.stops),
    conflicts: conflictsOf(service, offer, landings, date, occupancy),
    shiftConflicts: shiftRows(target),
  };
}

/**
 * For the sheet: puts `customerDay` (answerFor) on each of `times` and returns the choice itself, with the stops the commit
 * wants back. Undefined when it is not on offer, or not `wholeDay`: a route whose commit does not take scope 'customer'. Never throws: a failed read hides the choice.
 */
async function addToSheet(service, times, { caller, occupancy, office, wholeDay }) {
  if (!wholeDay) return undefined;
  try {
    const offer = await offerFor(service, caller);
    if (!offer) return undefined;
    const shiftRows = await shiftReader(service, offer, office);
    for (const time of times) time.customerDay = await answerFor(service, offer, time, { occupancy, shiftRows });
    return { stops: offer.stops.map((row) => slotOf(row, offer.addresses)), staying: offer.staying };
  } catch (err) {
    logger.warn(`[customer-day-move] not offered for ${service?.id}: ${err.message}`);
    return undefined;
  }
}

// Later today: the last stop first, so each one's new time is already clear. Otherwise in driving order.
function movingOrder(stops, landings, isSameDay) {
  const later = isSameDay && minutesOf(clock(landings.get(String(stops[0].id)).start)) > minutesOf(clock(stops[0].window_start));
  return later ? [...stops].reverse() : stops;
}

// Did the office unlink this stop since the sheet was read? Asked with the visit's row locked, never under the day's own lock:
// setLink (linked-day-jobs.js) holds that one while its insert waits for the visit's row.
async function unlinkedSince(trx, row) {
  if (!require('./linked-day-jobs').linkedJobsLive()) return false;
  return Boolean(await trx('linked_day_choices').where({ scheduled_service_id: row.id, unlinked: true }).first('unlinked'));
}

// Does the visit still go to the address the sheet named? The property or the customer may hold it.
async function sameAddress(trx, row, address) {
  const customer = await trx('customers').where({ id: row.customer_id }).first();
  const visits = await require('./day-visits').loadDayVisits(trx, row.customer_id, dateOnlyString(row.scheduled_date));
  const visit = visits.find((v) => v.id === row.id);
  return Boolean(visit) && addressOf(visit, customer) === address;
}

// Runs inside the move, under its locks: a stop that went to another account or was unlinked by the office since the sheet was
// read stays, and so does one whose plan, home or service changed, that the office must review first, or that its technician started, unless it is the stop that was tapped.
const asShownGuard = (row, { tapped, address }) => async ({ trx }) => {
  const now = await trx('scheduled_services').where({ id: row.id }).forUpdate().first();
  const [problem] = [
    now?.customer_id !== row.customer_id && 'this stop is on another account now',
    movingPlan(now || {}) !== movingPlan(row) && 'this stop\'s plan changed',
    (jobOf(now || {}) !== jobOf(row) || !await sameAddress(trx, row, address)) && 'this stop\'s home or service changed',
    !tapped && !notStarted(now || {}) && 'this stop is under way',
    !require('./day-visits').toldToCustomer(now || {}) && 'the office has not reviewed this stop',
    await unlinkedSince(trx, row) && 'the office unlinked this stop',
  ].filter(Boolean);
  if (problem) throw notAsShown(`Cannot reschedule: ${problem}`);
};

const notAsShown = (reason) => Object.assign(new Error(reason), { statusCode: 409, notAsShown: true });
const quietly = (what, id, run) => Promise.resolve().then(run).catch((err) => logger.error(`[customer-day-move] ${what} failed for ${id}: ${err.message}`));

// Does this stop take its plan's later visits along? As for one stop (rain-out.js commit).
const shiftsPlan = (row, date, { requireAssignedTechnicianId: technicianId, allowSeriesForAssignedTechnician: allowed }) => (
  require('./lawn-rounds').quickMoveShiftsPlan(row, date) && (!technicianId || allowed === true));

// Every visit the move may write, with the day and route it leaves and the ones it lands on: [{ id, techId, from, to }]. Read
// before the save, so that it can take every lock before its first write.
async function placesOf({ stops, day, landings, date, who }) {
  const { planCallFollowUpShift } = require('./call-booking-catalog');
  const places = stops.map((row) => ({ id: row.id, techId: row.technician_id, from: day, to: date }));
  for (const row of stops) {
    const followUps = await planCallFollowUpShift({ conn: db, parentServiceId: row.id, fromDate: day, toDate: date });
    places.push(...followUps.map((visit) => ({ id: visit.id, techId: visit.technician_id, from: visit.day, to: visit.new_day })));
    if (!shiftsPlan(row, date, who)) continue;
    const { occurrences = [] } = await require('./rebooker').previewSeriesMove(row.id, date, landings.get(String(row.id)));
    const visits = await db('scheduled_services').whereIn('id', occurrences.map((visit) => visit.id)).select('id', 'technician_id');
    places.push(...occurrences.map((visit) => ({ id: visit.id, techId: visits.find((one) => one.id === visit.id)?.technician_id, from: visit.from_date, to: visit.to_date })));
  }
  return places;
}

// One stop in the shared save, pinned to where the sheet showed it: with its plan, or alone when the plan cannot follow. Any other
// failure is thrown, and takes every stop back.
async function moveOne(trx, row, { service, landings, date, addresses, reasonCode, qualityDates, who }) {
  const rebooker = require('./rebooker');
  const window = landings.get(String(row.id));
  const { actorUserId, initiatedBy, requireAssignedTechnicianId, movesWholePlan } = who;
  const shownAt = {
    scheduled_date: row.scheduled_date, window_start: row.window_start, window_end: row.window_end,
    ...(requireAssignedTechnicianId ? { technician_id: requireAssignedTechnicianId } : {}),
  };
  const options = {
    trx, allowLive: true, overlapAdvisory: true, placeInRoute: true, locationsReady: true, qualityDates, ...(actorUserId ? { actorId: actorUserId } : {}),
    moveGuard: asShownGuard(row, { tapped: row.id === service.id, address: addresses.get(String(row.id)) }),
  };
  let planStayed = null;
  if (shiftsPlan(row, date, who)) {
    try {
      const moved = await rebooker.rescheduleSeries(row.id, date, window, reasonCode, initiatedBy, {
        ...options, sourceSurface: 'quick_move', expectScope: 'series', movesWholePlan, notifyRequested: false, expectAnchor: shownAt,
      });
      // A move someone else's tap already made is theirs, and so is its text.
      if (moved.replayed) throw notAsShown('this stop had already moved');
      return { row, window, moved };
    } catch (err) {
      if (err.notAsShown || err.code === '40P01') throw err;
      planStayed = err;
    }
  }
  const moved = await rebooker.reschedule(row.id, date, window, reasonCode, initiatedBy, { ...options, excludeServiceIds: [row.id], seriesPolicy: 'single', expect: shownAt });
  return { row, window, moved, planStayed };
}

// Every stop lands or none moves: [{ row, window, moved, planStayed }]. Throws with nothing saved.
async function saveMoves(move) {
  const { service, stops, day, landings, date } = move;
  const places = await placesOf(move);
  if (require('./scheduling/arrival-route').arrivalWindowRoutingEnabled()) await require('./scheduling/day-stops').preloadServiceLocations(db, places.map(({ id }) => id));
  const { lockJobs, twice } = require('./linked-visits-move');
  return twice(() => db.transaction(async (trx) => {
    await lockJobs(trx, {
      customerId: service.customer_id, days: [...new Set([day, date])].sort(), ids: [...new Set(places.map(({ id }) => id))], moving: stops.map(({ id }) => id),
      routes: places.flatMap(({ techId, from, to }) => [{ techId, date: from }, { techId, date: to }]),
    });
    const saved = [];
    for (const row of movingOrder(stops, landings, date === day)) saved.push(await moveOne(trx, row, move));
    return saved;
  }));
}

// What follows the save, stop by stop: the mover's own follow-through, its plan's later visits, and the office's card when they stayed.
async function followThrough(saved, { date, reasonCode, qualityDates, who }) {
  for (const { row, window, moved, planStayed } of saved) {
    await quietly('follow-through', row.id, moved.postCommit);
    if (moved.seriesMoveId) {
      await quietly('later visits', row.id, () => require('../routes/admin-dispatch').applySeriesMoveEffects({
        result: moved, serviceId: row.id, newDate: date, newWindow: window, notify: false, actorId: who.actorUserId || null, reasonText: null, qualityDates,
      }));
    }
    if (planStayed) {
      logger.warn(`[customer-day-move] the plan of ${row.id} stayed: ${planStayed.message}`);
      await quietly('record', row.id, () => planStayed.recordFailedMove?.());
      await rainOut().ringPlanStayed(row, { date, reasonCode });
    }
  }
  return saved.map(({ row, window, moved }) => ({
    id: row.id, ok: true, newDate: date, newWindow: window, smsSent: false, smsReason: 'not_requested',
    // applySeriesMoveEffects already told the boards about this stop.
    ...(moved.seriesMoveId ? { boardBroadcastBySeriesEffects: true, seriesMoveId: moved.seriesMoveId } : {}),
    ...(moved.warnings?.length ? { warnings: moved.warnings } : {}),
  }));
}

// Why none of the stops moved, in the words the sheet knows.
function whyNoneMoved(err) {
  if (err.code === 'completing') return 'stop_completing';
  return err.statusCode === 409 ? 'stops_changed' : 'stops_not_moved';
}

// What the text told the customer about each stop, for the readers of "what were they told" (no-show-detector.js). A stop
// whose hour neither the text nor its page gave was told the day alone.
const toldStamp = (stops, landings, { date, link }) => ({ body, dayOnly }) => {
  const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
  const listed = Boolean(link) && stripSmsUrlScheme(body).includes(stripSmsUrlScheme(link));
  const members = stops.map((row, i) => ({
    r: { scheduled_service_id: row.id }, dayOnly: dayOnly || (i > 0 && !listed),
    apptTime: parseETDateTime(`${date}T${clock(landings.get(String(row.id)).start)}`),
  }));
  const { digest_members: digestMembers, digest_service_ids: ids } = require('./same-day-reminder-digest').buildDigestAuditMeta('24h', members);
  // day_move: reminder-day.js reopenLostDays gives the reminders this text closed back when its page stops listing the day.
  return { digest_members: digestMembers, digest_service_ids: ids, linked_scheduled_service_ids: ids, day_move: { day: date } };
};

const byLanding = (stops, landings) => [...stops].sort((a, b) => clock(landings.get(String(a.id)).start).localeCompare(clock(landings.get(String(b.id)).start)));

// A text about these stops: the first one at its new time, and for several, their number and the link that lists the day.
async function textAbout(stops, { service, landings, date }) {
  const [first] = stops;
  const { url: link } = stops.length > 1
    ? await require('./appointment-link').buildAppointmentLink(first.id, { customerId: service.customer_id, day: date }) : { url: null };
  const job = rainOut().aboutStops(first, stops.length, { ids: stops.map((row) => row.id), link });
  return { job, chosen: { date, window: landings.get(String(first.id)) }, link };
}

// Measures the note on the very text that will carry it: { ok, prebuiltSms } or the refusal.
async function measureNote({ job, chosen }, { service, note, reasonCode }) {
  if (!note || !service.phone) return { ok: true };
  return rainOut().prepareNoteRungSms({
    serviceId: job.id, service: { ...service, id: job.id, service_type: job.service_type, dayText: job.dayText }, target: chosen, note, reasonCode,
  });
}

// Asked as the text leaves (send-customer-message.js preSendCheck): the link opens the customer's whole day, so it goes only to
// the number that is theirs now, about stops that are still theirs, and for several only while the page may list them.
const stillFor = (service, stops, landed) => async ({ database = db } = {}) => {
  const holder = await database('customers').where({ id: service.customer_id }).first('phone');
  const theirs = await stillTheirs(service.customer_id, stops, landed, database);
  const listed = stops.length < 2 || await oneTextOn(service.customer_id, landed.date, stops, database);
  return listed && holder?.phone === service.phone && theirs.length === stops.length ? { ok: true }
    : { ok: false, code: 'CUSTOMER_CHANGED', reason: 'the customer\'s number or stops changed while the stops moved' };
};

// Sent after the moves, so the note is measured again on what did move: one that no longer fits is left out, never a third
// segment. `noted`: the note went with it.
async function sendText({ stops, text: checked }, { service, landings, date, note, reasonCode, ...rest }) {
  try {
    const text = checked || await textAbout(stops, { service, landings, date });
    const measured = await measureNote(text, { service, note, reasonCode });
    if (!measured.ok) logger.warn(`[customer-day-move] the note for ${text.job.id} was left out: ${measured.reason}`);
    const sms = await rainOut().sendMovedSms({
      job: text.job, chosen: text.chosen, serviceId: text.job.id, reasonCode, ...rest, customerNote: measured.ok ? note : null, prebuiltSms: measured.prebuiltSms || null,
      customer: { id: service.customer_id, phone: service.phone, first_name: service.first_name, zip: service.zip, latitude: service.customer_latitude, longitude: service.customer_longitude },
      day: { sendArgs: { preSendCheck: stillFor(service, stops, { landings, date }) }, ...(stops.length > 1 ? { stamp: toldStamp(stops, landings, { date, link: text.link }) } : {}) },
    });
    return { ...sms, noted: Boolean(note) && measured.ok };
  } catch (err) {
    logger.warn(`[customer-day-move] the text for ${stops[0].id} failed after the move: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

// The stops, where they land and the measured note, all read before anything moves; or why the move is refused.
async function planMove({ service, target, reasonCode, shownStops, ...asked }) {
  if (SINGLE_STOP_REASONS.includes(reasonCode)) return refuse('customer_day_reason');
  const { requireAssignedTechnicianId: technicianId } = asked;
  const offer = await offerFor(service, { isAdmin: !technicianId, technicianId });
  if (!offer || !sameSlots(shownStops, offer)) return refuse('stops_changed');
  const date = String(target.date).split('T')[0];
  const landings = landingsOf({ service, stops: offer.stops, target });
  const problem = landingProblem(offer, landings, date);
  if (problem) return refuse(problem);
  const oneText = await oneTextOn(service.customer_id, date, offer.stops);
  if (asked.note && asked.notifyCustomer) {
    const text = await textAbout(oneText ? byLanding(offer.stops, landings) : [service], { service, landings, date });
    const measured = await measureNote(text, { service, note: asked.note, reasonCode });
    if (!measured.ok) return measured;
  }
  return { ok: true, offer, date, landings, oneText };
}

// The plans that moved with their visit: their customer was told, as after a single move's own text (rain-out.js commit).
async function closeSeriesTexts(results) {
  const ids = results.map((r) => r.seriesMoveId).filter(Boolean);
  if (!ids.length) return;
  await db('series_moves').whereIn('id', ids).update({ customer_notified: true, notified_at: db.fn.now() })
    .catch((err) => logger.warn(`[customer-day-move] series text markers not saved: ${err.message}`));
}

// The moved stops as the texts to send, [{ stops, text }]: one about all of them, with the link it was checked with, or one
// each when that link cannot be made or the day may no longer be listed (another visit landed on it meanwhile).
async function textsFor(stops, { oneText, ...about }) {
  const each = stops.map((row) => ({ stops: [row] }));
  if (!oneText || stops.length < 2 || !await oneTextOn(about.service.customer_id, about.date, stops).catch(() => false)) return each;
  const text = await textAbout(stops, about);
  return text.link ? [{ stops, text }] : each;
}

// The moved stops that are still this customer's, live, and where they landed: what the page lists (day-visits.js). The moves
// are saved by now, so a failed read means no text, not a failed run.
async function stillTheirs(customerId, moved, { landings, date }, conn = db) {
  try {
    const { loadDayVisits, toldToCustomer } = require('./day-visits');
    const listed = (await loadDayVisits(conn, customerId, date)).filter((v) => toldToCustomer(v));
    return moved.filter((row) => listed.some((v) => v.id === row.id && v.start === clock(landings.get(String(row.id)).start)));
  } catch (err) {
    logger.error(`[customer-day-move] no text for customer ${customerId}, their stops could not be read again: ${err.message}`);
    return [];
  }
}

// Tells the customer, and each text's outcome is the outcome of every stop it stands for. A stop that has gone to another
// account, was cancelled or moved again since is left out. The note goes only with the stop it was written for.
async function tellMoved(results, moved, { service, note, ...send }) {
  const outcomes = new Map(moved.map((row) => [String(row.id), { sent: false, reason: 'stop_changed' }]));
  const texts = await textsFor(await stillTheirs(service.customer_id, moved, send), { service, ...send });
  const sent = [];
  for (const text of texts) {
    const sms = await sendText(text, { service, note: text.stops.some((row) => row.id === service.id) ? note : null, ...send });
    if (sms.sent) sent.push(sms);
    // Without the sender's saved record of this text, reminder-day.js could never give the other stops' reminders back.
    text.stops.forEach((row, i) => outcomes.set(String(row.id), { ...sms, reminderDue: i > 0 && !sms.auditLogId }));
  }
  const smsOf = (r) => (r.ok ? outcomes.get(String(r.id)) : null);
  await closeSeriesTexts(results.filter((r) => smsOf(r)?.sent));
  return {
    // The customer was texted, but without what the staff wrote.
    noteLeftOut: Boolean(note) && sent.length > 0 && !sent.some((sms) => sms.noted),
    results: results.map((r) => (smsOf(r) ? { ...r, smsSent: smsOf(r).sent, smsReason: smsOf(r).sent ? null : smsOf(r).reason, reminderDue: smsOf(r).reminderDue } : r)),
  };
}

// The stops that moved without the later visits the sheet had said would move too: rain-out.js commit() moves the visit alone
// when its plan cannot follow, and rings the office.
const plansThatStayed = (results, stops, date) => {
  const { quickMoveShiftsPlan } = require('./lawn-rounds');
  return results.filter((r) => r.ok && !r.seriesMoveId && quickMoveShiftsPlan(stops.find((row) => row.id === r.id), date)).map((r) => r.id);
};

// Every visit that moved, plan visits included, with where it was: [{ id, before }].
async function movedVisits(results, stops) {
  const plans = await db('series_moves').whereIn('id', results.map((r) => r.seriesMoveId).filter(Boolean)).pluck('rows');
  return [...plans.flat(), ...stops.map((row) => ({ id: row.id, before: row }))];
}

const sharedHour = (a, b) => dateOnlyString(a.scheduled_date) === dateOnlyString(b.scheduled_date)
  && clock(a.window_start) < clock(b.window_end) && clock(b.window_start) < clock(a.window_end);

// The mover warns of any overlap, also of two moved visits that shared an hour before (two services at one home). Such a
// warning goes when nothing else is in that hour. A failed check keeps every warning.
async function realWarnings(results, stops) {
  if (!results.some((r) => r.warnings?.length)) return results;
  const { slotOverlapWarning, ADMIN_OCCUPANCY_EXCLUDE_STATUSES: excludeStatuses } = require('./scheduling/window-rules');
  const { findConflictingVisits } = require('./scheduling/occupancy');
  try {
    const before = new Map((await movedVisits(results, stops)).map((visit) => [visit.id, visit.before]));
    const sharing = (id) => [...before.keys()].filter((other) => other === id || sharedHour(before.get(id), before.get(other)));
    const ours = await db('scheduled_services').whereIn('id', [...before.keys()])
      .whereNotNull('window_start').whereNotNull('window_end').select('id', 'scheduled_date', 'window_start', 'window_end', 'technician_id');
    const clashes = new Set();
    const warned = ours.map((row) => ({ ...row, warning: slotOverlapWarning(dateOnlyString(row.scheduled_date)) }))
      .filter((row) => results.some((r) => r.warnings?.includes(row.warning)));
    for (const row of warned) {
      const found = await findConflictingVisits({
        db, date: dateOnlyString(row.scheduled_date), windowStart: clock(row.window_start), windowEnd: clock(row.window_end),
        excludeServiceIds: sharing(row.id), excludeStatuses, technicianId: row.technician_id, includeInterviews: true,
      });
      if (found.length) clashes.add(row.warning);
    }
    // Each line is said once, not once for every stop in that hour.
    const done = new Set(warned.map((row) => row.warning).filter((warning) => !clashes.has(warning)));
    return results.map((r) => (r.warnings ? { ...r, warnings: r.warnings.filter((warning) => !done.has(warning) && done.add(warning)) } : r));
  } catch (err) {
    logger.warn(`[customer-day-move] overlap warnings not re-checked: ${err.message}`);
    return results;
  }
}

/**
 * commit() for scope 'customer', in the answer shape of the other scopes. `service` is the tapped stop as commit() read it,
 * `shownStops` the stops the sheet showed. Each moved stop answers smsSent: true when the one text, which stands for all of
 * them, went out: the routes then close and re-arm its reminders as for a text of its own.
 */
async function commitCustomerDay({ service, target, reasonCode, notifyCustomer, note, shownStops, ...who }) {
  const plan = await planMove({ service, target, reasonCode, notifyCustomer, note, shownStops, ...who });
  if (!plan.ok) return plan;
  const { offer: { stops, day, addresses }, date, landings, oneText } = plan;
  const qualityDates = new Set();
  const move = { service, stops, day, addresses, landings, date, reasonCode, qualityDates, who };
  let saved;
  try {
    saved = await saveMoves(move);
  } catch (err) {
    logger.error(`[customer-day-move] no stop of customer ${service.customer_id} moved: ${err.message}`);
    return refuse(whyNoneMoved(err));
  }
  const results = await followThrough(saved, move);
  const told = notifyCustomer ? await tellMoved(results, byLanding(stops, landings), {
    service, landings, date, note, reasonCode, oneText, actorUserId: who.actorUserId, operatorInitiated: who.operatorInitiated,
  }) : { results };
  // expectSchedule: the route syncs each reminder after the whole run, and must not undo a newer move.
  const answers = (await realWarnings(told.results, stops)).map((r) => ({ ...r, expectSchedule: { date, windowStart: r.newWindow.start } }));
  return { ...rainOut().summarizeCommitResults(answers), qualityDates: [...qualityDates], plansStayed: plansThatStayed(results, stops, date), ...(told.noteLeftOut ? { noteLeftOut: true } : {}) };
}

// Did the text about this moved stop also stand for its reminder? Asked by the route that syncs the reminders.
const closesReminder = (moved) => moved.smsSent === true && !moved.reminderDue;

module.exports = { addToSheet, commitCustomerDay, landingsOf, closesReminder };
