'use strict';
/**
 * The gas gauge at the end of each trip (owner 2026-12-31: "we can see where the tech filled up").
 *
 * Bouncie's events carry the gallons a trip burned but never the gauge, and its vehicle list tells only the level of
 * now. So each verified trip-end reads that list once and keeps the level. A fill-up is then the rise from one trip end
 * to the next, plus what the trip between burned. A reading Bouncie took well before or after the trip ended is not that trip's
 * level: the truck may have driven or filled up since. It is left out, never guessed.
 */
const db = require('../models/db');
const logger = require('./logger');
const bouncie = require('./bouncie');
const { extractImei, tripIdentity, explicitTripEndTime } = require('./bouncie-payload');

// Bouncie stamps the end of a trip and the gauge apart.
const GAUGE_LAG_MS = 5 * 60 * 1000;

/** The row to keep, or null when the event or the gauge cannot be told. Pure. */
function readingOf(payload, vehicles) {
  const imei = extractImei(payload);
  const tripId = tripIdentity(payload);
  const endedAt = Date.parse(explicitTripEndTime(payload) ?? '');
  const vehicle = vehicles.find((v) => String(v.imei).trim() === imei);
  const readAt = Date.parse(vehicle?.lastUpdated ?? '');
  const percent = Number(vehicle?.fuelLevel);
  if (!imei || !tripId || !(percent > 0 && percent <= 100) || !(Math.abs(readAt - endedAt) <= GAUGE_LAG_MS)) return null;
  return { vehicle_imei: imei, bouncie_trip_id: tripId, trip_ended_at: new Date(endedAt), fuel_percent: percent, gauge_read_at: new Date(readAt) };
}

/** Keeps the gauge at a trip's end, once per trip. Never throws: a reading that failed is only missing. */
async function noteFuelAtTripEnd({ eventType, payload }, conn = db) {
  if (eventType !== 'trip-end' || !process.env.BOUNCIE_CLIENT_ID || !process.env.BOUNCIE_CLIENT_SECRET) return;
  try {
    const reading = readingOf(payload, await bouncie.getVehicles());
    if (reading) await conn('vehicle_fuel_readings').insert(reading).onConflict(['vehicle_imei', 'bouncie_trip_id']).ignore();
  } catch (err) {
    logger.warn(`[fuel-readings] gauge not kept (${err.code || err.name || 'error'})`);
  }
}

module.exports = { noteFuelAtTripEnd, readingOf };
