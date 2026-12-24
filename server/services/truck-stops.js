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
const { STOP_MINUTES, stopError, loadRouteDay, bestSlot } = require('./truck-stop-plan');
const gasStations = require('./gas-stations');
const { etDateString, etParts, addETDays, dateOnlyString } = require('../utils/datetime-et');

// The two branches the company uses (owner 2026-12-24), with siteone.com's own address. Both open Monday to Friday, 7 to 4; their
// Saturday hours are seasonal and off now (owner 2026-12-24). Minutes of the day, by weekday from Sunday.
const HOURS = [null, ...Array(5).fill([7 * 60, 16 * 60]), null];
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

const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

async function siteOnePlace(stopKey, date) {
  const store = SITEONE[stopKey.slice('siteone:'.length)];
  if (!store) throw stopError('Unknown store.', 400);
  const hours = HOURS[weekday(date)];
  if (!hours) throw stopError(`SiteOne ${store.name} is closed that day.`);
  const { pin } = await resolveReminderPin(store.address); // free: the county's map, then the Census
  if (!pin) throw stopError('The store was not found on the map. Try again.', 502);
  return { lat: Number(pin.lat), lng: Number(pin.lng), hours, title: `Stop at SiteOne (${store.name})`, address: store.address };
}

function gasPlace(station) {
  const [lat, lng] = [Number(station?.lat), Number(station?.lng)];
  if (!/^[\w-]{10,300}$/.test(station?.placeId || '') || !isInServiceAreaBox(lat, lng)) throw stopError('Unknown gas station.', 400);
  return { lat, lng, hours: null, title: 'Get gas', address: null, placeId: station.placeId };
}

// Google lets a place's coordinates be kept for 30 days; its id, forever.
const forgetOldPins = (conn, now) => conn('calendar_reminders').where({ stop_key: 'gas' }).whereNotNull('lat')
  .where('reminder_date', '<', etDateString(addETDays(now, -28))).update({ lat: null, lng: null })
  .catch((err) => logger.warn(`[truck-stops] old gas pins not cleared: ${err.message}`));

/** Up to three gas stations that fit the technician's day. One paid lookup. */
async function gasFor({ technicianId, date, now = new Date(), conn = db }) {
  if (!gasStations.available()) throw stopError('Gas prices are off.', 404);
  await forgetOldPins(conn, now);
  return gasStations.findStations(await loadRouteDay({ technicianId, date, now, conn }), { now, conn });
}

// An order is collected once: the first technician to add the store has it. Locked, so two asking at the same moment take turns.
async function claimStore(trx, { technicianId, date, stopKey }) {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['truck-stop', `${stopKey}:${date}`]);
  const taken = (await addedStops({ date, conn: trx })).find((stop) => stop.stopKey === stopKey && stop.technicianId !== technicianId);
  if (taken) throw stopError(`${taken.technicianName || 'Someone else'} has it.`);
}

/** Adds a stop where it costs the least driving and makes no visit late. `stopKey`: 'gas' with `station`, or 'siteone:<branch>'. */
async function addStop({ technicianId, date, stopKey, station, actor, now = new Date(), conn = db }) {
  const place = stopKey === 'gas' ? gasPlace(station) : await siteOnePlace(String(stopKey || ''), date);
  // Read, checked and saved under the day's own lock, so two stops added at once, or a visit booked meanwhile, cannot take the same time.
  return conn.transaction(async (trx) => {
    if (stopKey !== 'gas') await claimStore(trx, { technicianId, date, stopKey });
    await lockTechDays(trx, [{ techId: technicianId, date }]);
    return saveInDay({ trx, place, stopKey, technicianId, date, actor, now });
  });
}

async function saveInDay({ trx, place, stopKey, technicianId, date, actor, now }) {
  const slot = bestSlot(await loadRouteDay({ technicianId, date, now, conn: trx }), place);
  if (!slot) throw stopError('It does not fit without making a visit late.');
  const reminder = await createReminder({
    conn: trx, actor, place: { stopKey, lat: place.lat, lng: place.lng, placeId: place.placeId || null },
    input: { kind: 'reminder', title: place.title, address: place.address, reminderDate: date, reminderTime: clock(slot.startMin), durationMinutes: STOP_MINUTES, assignedToId: technicianId },
  });
  return { id: reminder.id, time: reminder.reminderTime, addedMin: slot.addedMin };
}

/** Whether a stop added for today is still ahead: not done, and no more than an hour past its time. */
async function stopAhead({ technicianId = null, now = new Date(), conn = db }) {
  const { hour, minute } = etParts(now);
  const row = await conn('calendar_reminders').where({ reminder_date: etDateString(now), status: 'active' }).whereNotNull('stop_key')
    .where('reminder_time', '>=', clock(Math.max(0, hour * 60 + minute - 60)))
    .modify((q) => { if (technicianId) q.where({ assigned_to_id: technicianId }); }).first('id');
  return Boolean(row);
}

/** The stops added for a day. A technician reads their own in full; of anyone else's, only that a store is taken and by whom. */
async function addedStops({ technicianId = null, date, conn = db }) {
  const rows = await conn('calendar_reminders as cr').join('technicians as t', 't.id', 'cr.assigned_to_id')
    .where('cr.reminder_date', date).whereNotNull('cr.stop_key').whereIn('cr.status', ['active', 'completed']).orderBy('cr.reminder_time')
    .select('cr.id', 'cr.assigned_to_id', 'cr.stop_key', 'cr.status', 'cr.title', 'cr.reminder_time', 'cr.address', 'cr.lat', 'cr.lng', 'cr.google_place_id', 't.name');
  return rows.filter((row) => !technicianId || row.assigned_to_id === technicianId || row.stop_key !== 'gas').map((row) => ({
    stopKey: row.stop_key, status: row.status, technicianId: row.assigned_to_id, technicianName: String(row.name || '').trim().split(/\s+/)[0],
    ...(!technicianId || row.assigned_to_id === technicianId ? {
      id: row.id, title: row.title, time: row.reminder_time, placeId: row.google_place_id,
      destination: row.address || (row.lat == null ? null : `${Number(row.lat)},${Number(row.lng)}`),
    } : {}),
  }));
}

const LAST_DAY = 14;
const canPlan = (date, now = new Date()) => date >= etDateString(now) && dateOnlyString(date) <= etDateString(addETDays(now, LAST_DAY));

module.exports = { siteOneStop, gasFor, addStop, addedStops, stopAhead, canPlan };
