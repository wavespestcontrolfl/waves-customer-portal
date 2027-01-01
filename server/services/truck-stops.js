/**
 * Stops a technician chooses to add to their day from the Truck page (owner 2026-12-24): gas, or a SiteOne branch holding an order.
 * Each is a calendar reminder with a time and a place, so every schedule and route reader already plans around it. No visit moves
 * and no customer is told anything.
 */
const db = require('../models/db');
const logger = require('./logger');
const { createReminder } = require('./calendar-reminders');
const { resolveReminderPin } = require('./calendar-reminders-geo');
const { lockTechDays } = require('./scheduling/tech-day-lock');
const { isInServiceAreaBox } = require('./service-area');
const { isClosedHoliday } = require('./scheduling/holidays');
const { STOP_MINUTES, stopError, minuteOf, loadRouteDay, bestSlot } = require('./truck-stop-plan');
const gasStations = require('./gas-stations');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString, dateOnlyWeekday, addDateOnlyDays, formatDateOnly } = require('../utils/date-only');

// The two branches the company uses (owner 2026-12-24), with siteone.com's own address. Both open Monday to Friday, 7 to 4; their
// Saturday hours are seasonal and off now (owner 2026-12-24). Minutes of the day, by weekday from Sunday.
const HOURS = [null, ...Array(5).fill([7 * 60, 16 * 60]), null];
// Closed on the six big holidays too (owner 2026-12-30: skip "weekends and holidays"), and on the weekday beside one that falls on a weekend.
const HOLIDAYS = new Set(['new_years_day', 'memorial_day', 'independence_day', 'labor_day', 'thanksgiving', 'christmas']);
const BESIDE = { 1: -1, 5: 1 }; // Monday for a Sunday's, Friday for a Saturday's
const SITEONE = {
  238: { name: 'Lakewood Ranch', address: '5115 Lena Rd, Bradenton, FL 34211' },
  9: { name: 'Sarasota', address: '6055 Clark Center Ave, Sarasota, FL 34238' },
};
const usualBranch = () => process.env.SITEONE_APPROVED_STORE_ID || '238';

/** The branch an order waits at, for the Truck page: { stopKey, branch }. A branch we have no address for cannot be added. */
function siteOneStop(branchStoreId) {
  const id = String(branchStoreId || usualBranch()).trim();
  return SITEONE[id] ? { stopKey: `siteone:${id}`, branch: SITEONE[id].name } : { stopKey: null, branch: null };
}

/** The one branch a text gives the address of, by its number and the first word of its street. */
function branchIn(text) {
  const ids = Object.keys(SITEONE).filter((id) => text.toLowerCase().includes(SITEONE[id].address.toLowerCase().split(' ', 2).join(' ')));
  return ids.length === 1 ? ids[0] : null;
}

const shortDay = (date) => formatDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric', year: undefined });
const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** When SiteOne is open on a date, [open, close], or null. */
function storeHours(date) {
  const day = dateOnlyWeekday(date);
  const off = [date, BESIDE[day] && addDateOnlyDays(date, BESIDE[day])].some((on) => isClosedHoliday(on, HOLIDAYS));
  return off ? null : HOURS[day];
}

const SEARCH_DAYS = 7;
// The days a store's stop can go on, from the one on screen to `until`: it is open, and today only while there is time before it closes.
function storeDays(date, now, until) {
  const today = etDateString(now);
  const last = until || [date, addDateOnlyDays(today, SEARCH_DAYS)].sort()[1];
  const days = [];
  for (let day = date; day <= last; day = addDateOnlyDays(day, 1)) {
    const hours = storeHours(day);
    if (hours && (day > today || minuteOf(now) + STOP_MINUTES <= hours[1])) days.push({ date: day, hours });
  }
  return days;
}

async function siteOnePlace(stopKey) {
  const store = SITEONE[stopKey.slice('siteone:'.length)];
  if (!store) throw stopError('Unknown store.', 400);
  const { pin } = await resolveReminderPin(store.address); // free: the county's map, then the Census
  if (!pin) throw stopError('The store was not found on the map. Try again.', 502);
  return { lat: Number(pin.lat), lng: Number(pin.lng), title: `Stop at SiteOne (${store.name})`, address: store.address };
}

function gasPlace(station) {
  const [lat, lng] = [Number(station?.lat), Number(station?.lng)];
  if (!/^[\w-]{10,300}$/.test(station?.placeId || '') || !isInServiceAreaBox(lat, lng)) throw stopError('Unknown gas station.', 400);
  return { lat, lng, title: 'Get gas', address: null, placeId: station.placeId };
}

// Google lets a place's coordinates be kept for 30 days; its id, forever.
const forgetOldPins = (conn, now) => conn('calendar_reminders').where({ stop_key: 'gas' }).whereNotNull('lat')
  .where('reminder_date', '<', etDateString(addETDays(now, -28))).update({ lat: null, lng: null })
  .catch((err) => logger.warn(`[truck-stops] old gas pins not cleared: ${err.message}`));

// The size the truck's own record holds (Equipment, specs).
async function tankSize(technicianId, conn) {
  // Loaded here: payments load this file through the alerts, and the truck check brings photo storage with it.
  const { DEAD_VEHICLE_STATUSES } = require('./truck-kit');
  const truck = await conn('equipment').where({ category: 'vehicle', assigned_to: technicianId }).whereNotIn('status', DEAD_VEHICLE_STATUSES).orderBy('name').first('specs');
  return Number(truck?.specs?.gas_tank_gal);
}

/** The gallons the tank needs, and up to three gas stations that fit the technician's day. One paid lookup. */
async function gasFor({ technicianId, date, percent, now = new Date(), conn = db }) {
  if (!gasStations.available()) throw stopError('Gas prices are off.', 404);
  await forgetOldPins(conn, now);
  const [day, tankGallons] = [await loadRouteDay({ technicianId, date, now, conn }), await tankSize(technicianId, conn)];
  return gasStations.findStations(day, { percent, tankGallons, now, conn });
}

// Two people at the same store at the same moment take turns.
const lockStore = (trx, stopKey) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['truck-stop', stopKey]);

// An order is collected once, so one technician has a store at a time, whatever day their stop is on. A stop that is done holds nothing:
// what is ready since then is another trip.
async function claimStore(trx, { technicianId, date, stopKey, now }) {
  await lockStore(trx, stopKey);
  const stops = (await addedStops({ date, ahead: true, now, conn: trx })).filter((stop) => stop.stopKey === stopKey && stop.status === 'active');
  const theirs = stops.find((stop) => stop.technicianId !== technicianId);
  if (theirs) throw stopError(`${theirs.technicianName || 'Someone else'} has it.`);
  if (stops.length) throw stopError('Already added.');
}

/**
 * Nothing waits at a store since `now`, so nobody stops there: a stop of that day is done, one of a later day comes off. `addedBy`: only
 * those added by then. Under lockStore.
 */
async function endStops(trx, { stopKey, now, addedBy = null }) {
  if (!stopKey) return; // a branch we have no address for never had one, and every other reminder has no store
  const day = etDateString(now);
  const active = () => trx('calendar_reminders').where({ stop_key: stopKey, status: 'active' }).modify((q) => { if (addedBy) q.where('created_at', '<=', addedBy); });
  await active().where('reminder_date', day).update({ status: 'completed', completed_at: now, updated_at: new Date() });
  await active().where('reminder_date', '>', day).update({ status: 'dismissed', updated_at: new Date() });
}

/**
 * Adds a stop where nobody is reached later and it costs the least driving. `stopKey`: 'gas' with `station`, on the day on screen
 * (`date`), or 'siteone:<branch>', on the first day from it with room for one. `keptUntil`: answers the last day its order is kept, or
 * null, and throws when the order is gone. It is asked once nobody else can add or collect there. `preview`: says when it would go and adds nothing.
 */
async function addStop({ technicianId, date, stopKey, station, keptUntil = () => null, preview = false, actor, now = new Date(), conn = db }) {
  const gas = stopKey === 'gas';
  const place = gas ? gasPlace(station) : await siteOnePlace(String(stopKey || ''));
  // Read, checked and saved under the day's own lock, so two stops added at once, or a visit booked meanwhile, cannot take the same time.
  return conn.transaction(async (trx) => {
    if (!gas) await claimStore(trx, { technicianId, date, stopKey, now });
    const until = gas ? null : await keptUntil(trx);
    for (const day of gas ? [{ date, hours: null }] : storeDays(date, now, until)) {
      await lockTechDays(trx, [{ techId: technicianId, date: day.date }]);
      const slot = await slotOn(trx, { technicianId, place, day, shown: date, now });
      if (slot && preview) return { date: day.date, time: clock(slot.startMin), addedMin: slot.addedMin };
      if (slot) return saveStop(trx, { place, stopKey, technicianId, date: day.date, slot, actor });
    }
    throw stopError(noRoom(gas, until));
  });
}

function noRoom(gas, until) {
  if (gas) return 'It does not fit that day.';
  return until ? `It does not fit by ${shortDay(until)}.` : `It does not fit in the next ${SEARCH_DAYS} days.`;
}

// A day that cannot be read is passed over, but for the one on screen: what is wrong there is said. A store waits past a day with no visits.
async function slotOn(trx, { technicianId, place, day, shown, now }) {
  try {
    return bestSlot(await loadRouteDay({ technicianId, date: day.date, now, conn: trx }), { ...place, hours: day.hours });
  } catch (err) {
    if (err.isOperational && (day.date !== shown || (day.hours && err.noVisits))) return null;
    throw err;
  }
}

async function saveStop(trx, { place, stopKey, technicianId, date, slot, actor }) {
  const reminder = await createReminder({
    conn: trx, actor, place: { stopKey, lat: place.lat, lng: place.lng, placeId: place.placeId || null },
    input: { kind: 'reminder', title: place.title, address: place.address, reminderDate: date, reminderTime: clock(slot.startMin), durationMinutes: STOP_MINUTES, assignedToId: technicianId },
  });
  return { id: reminder.id, date, time: reminder.reminderTime, addedMin: slot.addedMin };
}

// The stops still to come that day, of one technician or of everyone.
const stopsToCome = async ({ date, technicianId, now, conn }) => conn('calendar_reminders').where({ reminder_date: date, status: 'active' }).whereNotNull('stop_key').whereNotNull('lat')
  .modify((q) => {
    if (technicianId) q.where({ assigned_to_id: technicianId });
    if (date <= etDateString(now)) q.where('reminder_date', '>=', etDateString(now)).where('reminder_time', '>', clock(minuteOf(now)));
  }).orderBy('reminder_time').select('id', 'assigned_to_id', 'stop_key', 'lat', 'lng', 'reminder_time', 'duration_minutes');

/**
 * After an Optimize: each stop still to come that day finds its best place in the new order, on the same day. One that fits nowhere
 * keeps its time. `technicianId`: whose route was optimized; none is everyone's. Never throws: the new order is saved by then.
 */
async function refitStops({ date, technicianId = null, now = new Date(), conn = db }) {
  const kept = (err) => { logger.warn(`[truck-stops] an added stop keeps its time on ${date}: ${err.message}`); return []; };
  for (const stop of await stopsToCome({ date, technicianId, now, conn }).catch(kept)) await refitStop(stop, { date, now, conn }).catch(kept);
}

async function refitStop(stop, { date, now, conn }) {
  const hours = stop.stop_key === 'gas' ? null : storeHours(date);
  if (!hours && stop.stop_key !== 'gas') return; // moved by hand to a day the store is closed
  await conn.transaction(async (trx) => {
    await lockTechDays(trx, [{ techId: stop.assigned_to_id, date }]);
    const route = await loadRouteDay({ technicianId: stop.assigned_to_id, date, now, without: stop.id, conn: trx });
    const slot = bestSlot(route, { lat: Number(stop.lat), lng: Number(stop.lng), hours, minutes: stop.duration_minutes });
    // Only as it was read: one someone moved, handed over, made longer or re-addressed meanwhile keeps what they gave it.
    const { id, assigned_to_id, reminder_time, duration_minutes, lat, lng } = stop;
    if (slot) await trx('calendar_reminders').where({ id, status: 'active', reminder_date: date, assigned_to_id, reminder_time, duration_minutes, lat, lng }).update({ reminder_time: clock(slot.startMin), updated_at: new Date() });
  });
}

// A stop more than an hour past its time was passed by.
const anHourAgo = (now) => clock(Math.max(0, minuteOf(now) - 60));

/** Whether a stop added for today is still ahead: not done, and no more than an hour past its time. */
async function stopAhead({ technicianId = null, now = new Date(), conn = db }) {
  const row = await conn('calendar_reminders').where({ reminder_date: etDateString(now), status: 'active' }).whereNotNull('stop_key')
    .where('reminder_time', '>=', anHourAgo(now)).modify((q) => { if (technicianId) q.where({ assigned_to_id: technicianId }); }).first('id');
  return Boolean(row);
}

/**
 * The stops added for a day. `ahead`: a store's stop still ahead on any other day too. A technician reads their own in full; of
 * anyone else's, only that a store is taken and by whom.
 */
async function addedStops({ technicianId = null, date, ahead = false, now = new Date(), conn = db }) {
  const rows = await conn('calendar_reminders as cr').join('technicians as t', 't.id', 'cr.assigned_to_id')
    .whereNotNull('cr.stop_key').orderBy(['cr.reminder_date', 'cr.reminder_time'])
    .where((q) => {
      q.where('cr.reminder_date', date).whereIn('cr.status', ['active', 'completed']);
      if (ahead) q.orWhereRaw("(cr.stop_key <> 'gas' AND cr.status = 'active' AND (cr.reminder_date, cr.reminder_time) >= (?::date, ?))", [etDateString(now), anHourAgo(now)]);
    })
    .select('cr.id', 'cr.assigned_to_id', 'cr.stop_key', 'cr.status', 'cr.title', 'cr.reminder_date', 'cr.reminder_time', 'cr.address', 'cr.lat', 'cr.lng', 'cr.google_place_id', 't.name');
  return rows.filter((row) => !technicianId || row.assigned_to_id === technicianId || row.stop_key !== 'gas').map((row) => ({
    stopKey: row.stop_key, status: row.status, technicianId: row.assigned_to_id, technicianName: String(row.name || '').trim().split(/\s+/)[0],
    ...(!technicianId || row.assigned_to_id === technicianId ? {
      id: row.id, title: row.title, date: dateOnlyString(row.reminder_date), time: row.reminder_time, placeId: row.google_place_id,
      destination: row.address || (row.lat == null ? null : `${Number(row.lat)},${Number(row.lng)}`),
    } : {}),
  }));
}

const LAST_DAY = 14;
const canPlan = (date, now = new Date()) => date >= etDateString(now) && dateOnlyString(date) <= etDateString(addETDays(now, LAST_DAY));

module.exports = { siteOneStop, branchIn, storeHours, shortDay, lockStore, gasFor, addStop, endStops, refitStops, addedStops, stopAhead, canPlan };
