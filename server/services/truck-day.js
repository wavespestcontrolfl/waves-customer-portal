/**
 * The Truck page (/admin/truck): what a truck is short of for today's route.
 * Read-only. Every answer comes from a record; one with no record is left out
 * (gas with no recent tracker reading, tools on a truck with no tool list),
 * because the page never guesses.
 */
const db = require('../models/db');
const logger = require('./logger');
const bouncie = require('./bouncie');
const truckKit = require('./truck-kit');
const communityGates = require('./community-gates');
const { neighborhoodGateEntriesForVisits } = require('./neighborhood-access');
const { etDateString } = require('../utils/datetime-et');

const DONE_STATUSES = ['completed', 'skipped', 'cancelled', 'canceled', 'no_show', 'rescheduled'];
const GAS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const GAS_CACHE_MS = 5 * 60 * 1000;
const GAS_WAIT_MS = 4000;
let gasRead = null;

const hasText = (value) => Boolean(String(value || '').trim());

// One read of the trackers serves everyone for five minutes. A slow or failed
// tracker never holds up the page: it reads as no gas level.
async function trackerVehicles(now) {
  if (!process.env.BOUNCIE_CLIENT_ID || !process.env.BOUNCIE_CLIENT_SECRET) return [];
  if (!gasRead || now.getTime() - gasRead.at > GAS_CACHE_MS) {
    gasRead = { at: now.getTime(), vehicles: bouncie.getVehicles().catch((err) => {
      logger.warn(`[truck-day] gas level not read: ${err.message}`);
      return [];
    }) };
  }
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve([]), GAS_WAIT_MS); });
  try { return await Promise.race([gasRead.vehicles, late]); } finally { clearTimeout(timer); }
}

function gasOf(vehicle, now) {
  const percent = Number(vehicle?.fuelLevel);
  const readAt = Date.parse(vehicle?.lastUpdated || '');
  if (!(percent > 0 && percent <= 100) || !(now.getTime() - readAt <= GAS_MAX_AGE_MS)) return null;
  return { percent: Math.round(percent), readAt: new Date(readAt).toISOString() };
}

// Technician id -> the gas level of the vehicle their tracker is in, only where there is one.
async function gasByTechnician(technicianIds, { conn, now }) {
  const vehicles = await trackerVehicles(now);
  if (!vehicles.length || !technicianIds.length) return {};
  const byImei = new Map(vehicles.map((v) => [String(v.imei).trim(), v]));
  const rows = await conn('technicians').whereIn('id', technicianIds).whereNotNull('bouncie_imei').select('id', 'bouncie_imei');
  return Object.fromEntries(rows.map((row) => [row.id, gasOf(byImei.get(String(row.bouncie_imei).trim()), now)]).filter(([, gas]) => gas));
}

/**
 * Visits whose way in is a keypad gate the office confirmed, with no code for
 * it anywhere: not in the neighborhood's list, not on the customer. A home
 * with no gate on file is not named, since nothing says it has one.
 */
async function visitsMissingGateCode(visits, conn = db) {
  const guidance = await communityGates.gateGuidanceForVisits(conn, visits);
  const behindKeypad = visits.filter((visit) => guidance.get(visit.id)?.entryGate?.accessKind === 'keypad');
  if (!behindKeypad.length) return [];
  const customerIds = [...new Set(behindKeypad.map((visit) => visit.customer_id))];
  const [entries, communityCodes, prefs, saved] = await Promise.all([
    neighborhoodGateEntriesForVisits(conn, behindKeypad),
    conn('neighborhood_access').whereIn('neighborhood_id', [...new Set(behindKeypad.map((visit) => guidance.get(visit.id).neighborhoodId))])
      .whereNot('status', 'retired').pluck('neighborhood_id'),
    conn('property_preferences').whereIn('customer_id', customerIds).select('customer_id', 'neighborhood_gate_code'),
    conn('customer_access_codes').whereIn('customer_id', customerIds).where({ kind: 'neighborhood_gate' }).whereIn('status', ['active', 'found']).pluck('customer_id'),
  ]);
  const known = new Set([...saved, ...prefs.filter((row) => hasText(row.neighborhood_gate_code)).map((row) => row.customer_id)]);
  const communities = new Set(communityCodes);
  return behindKeypad
    .filter((visit) => !entries.has(visit.id) && !communities.has(guidance.get(visit.id).neighborhoodId) && !known.has(visit.customer_id))
    .map((visit) => visit.id);
}

async function truckRow(truck, { conn, now }) {
  const [toolsListed, gaps] = await Promise.all([
    truckKit.truckHasKeys(truck.id, conn),
    truck.technician_id ? truckKit.toolGapsForToday(truck.technician_id, truck, { now, conn }) : [],
  ]);
  return {
    id: truck.id, name: truck.name, technicianId: truck.technician_id, technicianName: truck.technician_name,
    toolsListed, missingTools: gaps.map((gap) => ({ serviceId: gap.serviceId, tools: gap.missing })),
  };
}

/** `technicianId`: only that technician's truck and visits. Null (the office): every truck. */
async function truckDay({ technicianId = null, now = new Date(), conn = db } = {}) {
  const date = etDateString(now);
  const [trucks, visits] = await Promise.all([
    truckKit.trucksOverview(conn, { technicianId }),
    conn('scheduled_services').where({ scheduled_date: date }).whereNotIn('status', DONE_STATUSES)
      .modify((q) => { if (technicianId) q.where({ technician_id: technicianId }); }),
  ]);
  const holders = [...new Set([...trucks.map((truck) => truck.technician_id), ...visits.map((visit) => visit.technician_id)].filter(Boolean))];
  const [gas, missingGateCodes] = await Promise.all([gasByTechnician(holders, { conn, now }), visitsMissingGateCode(visits, conn)]);
  return { date, trucks: await Promise.all(trucks.map((truck) => truckRow(truck, { conn, now }))), gas, missingGateCodes };
}

module.exports = { truckDay, _test: { gasOf, visitsMissingGateCode, resetGas: () => { gasRead = null; } } };
