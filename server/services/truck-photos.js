/**
 * Truck photos (owner 2026-12-27): seven pictures of the truck, twice a month, after a wash. One row of truck_photo_sets is
 * one full set. Nothing judges them, so they cost nothing: the office looks at the last set beside the new one.
 *
 * The truck is the login's own (services/truck-kit.js). The seven slots are those of the photo check that a model reads
 * (tech-truck-photo-check.js, off).
 */
const db = require('../models/db');
const PhotoService = require('./photos');
const logger = require('./logger');
const { etParts } = require('../utils/datetime-et');
const { TruckCheckError, lockTruck, truckForTechnician } = require('./truck-kit');
const { storeCheckPhotos, discardCheckPhotos } = require('./truck-check-extras');
const { PHOTO_SLOTS } = require('./tech-truck-photo-check');

const CLIENT_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LINK_SECONDS = 60 * 60;

// The 1st to the 15th, then the 16th to the end, Eastern time.
function halfMonthOf(date) {
  const { year, month, day } = etParts(date);
  return `${year}-${month}-${day <= 15 ? 1 : 2}`;
}

// Due until a full set is taken in this half of the month.
async function truckPhotosDue(vehicleId, { now = new Date(), conn = db } = {}) {
  const last = await conn('truck_photo_sets').where({ vehicle_id: vehicleId }).orderBy('taken_at', 'desc').first('taken_at');
  return !last || halfMonthOf(new Date(last.taken_at)) !== halfMonthOf(now);
}

function assertFullSet(files, clientKey) {
  if (!CLIENT_KEY_RE.test(String(clientKey || ''))) throw new TruckCheckError('invalid_results', 'clientKey must be 8 to 64 url-safe characters');
  const full = files?.size === PHOTO_SLOTS.length && PHOTO_SLOTS.every((slot) => files.get(slot)?.length === 1);
  if (!full) throw new TruckCheckError('invalid_results', 'All seven photos are needed, one of each.');
}

async function ownTruck(technicianId, vehicleId, conn) {
  const truck = await truckForTechnician(technicianId, conn);
  if (!truck) throw new TruckCheckError('no_truck', 'No truck is assigned to you');
  if (truck.id !== vehicleId) throw new TruckCheckError('kit_changed', 'Your truck changed since this was opened. Open it again.');
  return truck;
}

const savedSet = (conn, vehicleId, clientKey) => conn('truck_photo_sets').where({ vehicle_id: vehicleId, client_key: clientKey }).first('id', 'taken_at');

// The truck is read again under its lock: the office hands a truck over under the same one (routes/admin-equipment.js).
async function insertSet({ technicianId, vehicleId, clientKey, stored }) {
  const photos = Object.fromEntries([...stored].map(([slot, [photo]]) => [slot, photo]));
  return db.transaction(async (trx) => {
    await lockTruck(trx, vehicleId);
    await ownTruck(technicianId, vehicleId, trx);
    const [set] = await trx('truck_photo_sets')
      .insert({ vehicle_id: vehicleId, technician_id: technicianId, photos: JSON.stringify(photos), client_key: clientKey })
      .onConflict(['vehicle_id', 'client_key']).ignore().returning(['id', 'taken_at']);
    return set || null;
  });
}

// files: Map of slot -> [file]. A retry with the same clientKey answers with the set already saved.
async function saveTruckPhotos({ technicianId, vehicleId, clientKey, files }) {
  assertFullSet(files, clientKey);
  const truck = await ownTruck(technicianId, vehicleId, db);
  const had = await savedSet(db, truck.id, clientKey);
  if (had) return had;
  const stored = await storeCheckPhotos(technicianId, files);
  const set = await insertSet({ technicianId, vehicleId: truck.id, clientKey, stored }).catch(async (err) => {
    // Only a refusal is known to have saved nothing. Any other failure may still have been saved, so its pictures stay.
    if (err instanceof TruckCheckError) await discardCheckPhotos(stored);
    throw err;
  });
  if (set) return set;
  await discardCheckPhotos(stored);
  return savedSet(db, truck.id, clientKey);
}

// A picture that cannot be signed is left out, so the others still show.
async function linksBySlot(photos) {
  const links = await Promise.all(PHOTO_SLOTS.map(async (slot) => {
    try {
      return [slot, await PhotoService.getViewUrl(photos[slot].key, LINK_SECONDS)];
    } catch (err) {
      logger.error(`[truck-photos] photo link failed: ${err.message}`);
      return null;
    }
  }));
  return Object.fromEntries(links.filter(Boolean));
}

// The newest set and the one before it, newest first, with links that work for an hour.
async function lastTruckPhotos(vehicleId, conn = db) {
  const sets = await conn('truck_photo_sets').where({ vehicle_id: vehicleId }).orderBy('taken_at', 'desc').limit(2).select('id', 'taken_at', 'photos');
  return Promise.all(sets.map(async ({ id, taken_at: takenAt, photos }) => ({ id, takenAt, photos: await linksBySlot(photos) })));
}

module.exports = { halfMonthOf, truckPhotosDue, saveTruckPhotos, lastTruckPhotos };
