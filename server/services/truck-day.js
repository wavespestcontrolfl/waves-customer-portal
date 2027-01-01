/**
 * The Truck page (/admin/truck): what a truck is short of for today's route, or the next day with visits once today's are done.
 * Read-only. Every answer comes from a record; one with no record is left out
 * (gas with no recent tracker reading, tools on a truck with no tool list),
 * because the page never guesses.
 */
const db = require('../models/db');
const logger = require('./logger');
const bouncie = require('./bouncie');
const truckKit = require('./truck-kit');
const { gearPhotos } = require('./visit-gear');
const communityGates = require('./community-gates');
const { neighborhoodGateEntriesForVisits } = require('./neighborhood-access');
const accessCodes = require('./access-code-capture');
const { readEffectivePreferences } = require('./property-preferences-store');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

const DONE_STATUSES = ['completed', 'skipped', 'cancelled', 'canceled', 'no_show', 'rescheduled'];
const NEXT_DAY_LIMIT = 7;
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
async function gasByTechnician(technicianIds, { conn = db, now = new Date() } = {}) {
  const vehicles = await trackerVehicles(now);
  if (!vehicles.length || !technicianIds.length) return {};
  const byImei = new Map(vehicles.map((v) => [String(v.imei).trim(), v]));
  const rows = await conn('technicians').whereIn('id', technicianIds).whereNotNull('bouncie_imei').select('id', 'bouncie_imei');
  return Object.fromEntries(rows.map((row) => [row.id, gasOf(byImei.get(String(row.bouncie_imei).trim()), now)]).filter(([, gas]) => gas));
}

// A gate code this visit's technician would be shown: one saved for this home, by the visit card's own two readers. A code
// for another home, or for another visit, is none. A visit that moved while it was read answers next time, so it is not named.
async function visitHasGateCode(visit, conn) {
  const saved = await accessCodes.listForVisit(conn, { techRole: 'admin' }, visit.id);
  if (!saved.ok || saved.codes.some((row) => row.kind === 'neighborhood_gate')) return true;
  const { error, prefs, isSecondary, explicitOverrides } = await readEffectivePreferences(conn, visit.customer_id, visit.property_id || null);
  return Boolean(error) || hasText((isSecondary ? explicitOverrides : prefs)?.neighborhood_gate_code);
}

/**
 * Visits whose way in is a keypad gate the office confirmed, with no way through it on file: nothing the day's card would
 * show from the neighborhood's list (a code, or directions the office confirmed), and no code saved for that home. A home
 * with no gate on file is not named, since nothing says it has one.
 */
async function visitsMissingGateCode(visits, conn = db) {
  const guidance = await communityGates.gateGuidanceForVisits(conn, visits);
  const behindKeypad = visits.filter((visit) => guidance.get(visit.id)?.entryGate?.accessKind === 'keypad');
  if (!behindKeypad.length) return [];
  const entries = await neighborhoodGateEntriesForVisits(conn, behindKeypad);
  const missing = [];
  for (const visit of behindKeypad) {
    if (!entries.has(visit.id) && !await visitHasGateCode(visit, conn)) missing.push(visit.id);
  }
  return missing;
}

async function truckRow(truck, { conn, date }) {
  const [toolsListed, gaps] = await Promise.all([
    truckKit.truckHasKeys(truck.id, conn),
    truck.technician_id ? truckKit.toolGapsForToday(truck.technician_id, truck, { date, conn }) : [],
  ]);
  return {
    id: truck.id, name: truck.name, technicianId: truck.technician_id, technicianName: truck.technician_name,
    toolsListed, missingTools: gaps.map((gap) => ({ serviceId: gap.serviceId, tools: gap.missing })),
  };
}

// Visits still to do. A held time slot (no customer yet) is not a visit.
const openVisits = (conn, technicianId) => conn('scheduled_services').whereNotIn('status', DONE_STATUSES).whereNotNull('customer_id').whereNotNull('technician_id')
  .modify((q) => { if (technicianId) q.where({ technician_id: technicianId }); });

// Today while it has visits left, or a stop someone added that is still ahead (truck-stops.js), else the next day that has some, so a truck can be loaded the night before.
async function routeDate({ technicianId, now, conn }) {
  const today = etDateString(now);
  const { stopAhead } = require('./truck-stops');
  if (await stopAhead({ technicianId, now, conn })) return today;
  const row = await openVisits(conn, technicianId).whereBetween('scheduled_date', [today, etDateString(addETDays(now, NEXT_DAY_LIMIT))]).min('scheduled_date as day').first();
  return row?.day ? dateOnlyString(row.day) : today;
}

// Staff placed it by hand, whatever became of an automatic order before it.
const BY_HAND_SQL = "prr.metadata->'lastManualAction'->>'action' = 'mark_ordered'";

// When staff marked it bought, else when the portal ordered it. One with no time on it counts as bought now.
function boughtAt({ metadata, placed_at: placedAt }, now) {
  const { action, recordedAt } = metadata?.lastManualAction || {};
  return new Date((action === 'mark_ordered' && recordedAt) || placedAt || now);
}

// An order SiteOne said is ready has a card of its own, so a store is not named beside it, nor again once it was picked up. Not for that
// order, for any other at a branch where one waits (one stop is both), or for one bought before an email that could be about it.
const hasOwnCard = (ready, store) => ready.some((order) => order.requestIds.includes(store.requestId)
  || (order.stopKey === store.stopKey && (order.waiting || (!order.requestIds.length && order.readyAt > store.boughtAt))));

// Without its emails, an order at SiteOne is a stop like any other.
const siteOneReady = (options) => require('./procurement/siteone-ready').readyOrders(options).catch((err) => {
  logger.warn(`[truck-day] ready SiteOne orders not read: ${err.message}`);
  return [];
});

// What the account lists as still being made (siteone-account-orders.js). Without it, an order of ours is a stop like any other too.
const siteOneOpen = (options) => require('./procurement/siteone-ready').openOrders(options).catch((err) => {
  logger.warn(`[truck-day] open SiteOne orders not read: ${err.message}`);
  return [];
});

// Walk-in stores holding an order that is bought and not received yet: a stop on the way. The store the order was sent to,
// else the one the product is bought at. The order list has no field for shipped or collected, so a store that only ships is left out by name.
async function readPickups({ conn, now }) {
  const { liveOrderSql } = require('./procurement/order-dispatch');
  const { siteOneStop } = require('./truck-stops');
  const { counterStoresFor, isCounterStore, siteLink } = require('./procurement/order-cart');
  const ready = await siteOneReady({ conn, now });
  const waiting = ready.filter((order) => order.waiting);
  // One trip collects what is ready: an order still being made at that branch is not a second card.
  const open = (await siteOneOpen({ conn, now })).filter(({ stopKey }) => !waiting.some((order) => order.stopKey === stopKey));
  const rows = await conn('product_restock_requests as prr').leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id').leftJoin('vendors as v', 'v.id', 'vo.vendor_id')
    .where('prr.status', 'ordered').whereRaw(`(vo.id IS NULL OR ${liveOrderSql('vo')} OR ${BY_HAND_SQL})`).select('prr.id', 'prr.product_id', 'prr.metadata', 'vo.placed_at', 'v.name', 'v.website');
  const usual = await counterStoresFor([...new Set(rows.filter((row) => !row.name).map((row) => String(row.product_id)))]);
  const stores = rows.map((row) => ({ requestId: row.id, metadata: row.metadata, boughtAt: boughtAt(row, now), ...(row.name ? { name: row.name, website: siteLink(row.website) } : usual.get(String(row.product_id))) })).filter((store) => isCounterStore(store.name))
    .map((store) => (/^siteone\b/i.test(store.name) ? { ...store, ...siteOneStop(store.metadata?.branchStoreId) } : store)).filter((store) => !hasOwnCard(ready, store) && !open.some((order) => order.requestIds.includes(store.requestId) || order.stopKey === store.stopKey))
    .map(({ name, website, stopKey, branch }) => ({ name, website, ...(stopKey === undefined ? {} : { stopKey, branch }) }));
  const cards = [
    ...waiting.map(({ number, by, products, stopKey, branch }) => ({ name: 'SiteOne', stopKey, branch, ready: { number, by, products } })),
    ...open.map(({ number, products, stopKey, branch }) => ({ name: 'SiteOne', stopKey, branch, order: { number, products } })),
  ];
  return [...cards, ...[...new Map(stores.map((store) => [store.stopKey || store.name, store])).values()].sort((a, b) => a.name.localeCompare(b.name))];
}

// A failed read never holds up the page: it names no store.
const pickups = (options) => readPickups(options).catch((err) => {
  logger.warn(`[truck-day] orders to pick up not read: ${err.message}`);
  return [];
});

// Technician id -> gallons to fill for the visits still to do, by the sprayer's key in visit-gear.js: the mix plan's estimate. A lawn
// with no size on file is not in the gallons, so it is counted beside them. A failed read never holds up the page: it names no gallons.
async function sprayWater(technicianIds, { conn, date }) {
  const { buildRouteMixPlan } = require('./tech-mix-plan');
  try {
    const plans = await Promise.all(technicianIds.map((technicianId) => buildRouteMixPlan(conn, { technicianId, date })));
    return Object.fromEntries(plans.map(({ estimatedRigLoads: loads, missingLawnSqftStops }, index) => [technicianIds[index], {
      gallons: { lawn_gun_tip: loads.tank_110_1.gallons, backpack_sprayer: loads.flowzone_4_gal.gallons, bg_sprayer: loads.bg_1_gal.gallons },
      lawnsNotMeasured: missingLawnSqftStops,
    }]));
  } catch (err) {
    logger.warn(`[truck-day] spray water not read: ${err.message}`);
    return {};
  }
}

// What is on each truck now. A failed read never holds up the page: it names no amounts.
const truckStock = (trucks, conn) => require('./truck-stock').stockOnTrucks(trucks.map((truck) => ({ id: truck.id, technicianId: truck.technician_id })), conn).catch((err) => {
  logger.warn(`[truck-day] stock on trucks not read: ${err.message}`);
  return null;
});

/**
 * `technicianId`: only that technician's truck and visits. Null (the office): every truck. `day`: a day to look ahead at; a past one,
 * or none, is the next route. Gas, orders to pick up and what is on a truck are true now, so they go with the next route only.
 */
async function truckDay({ technicianId = null, day = null, now = new Date(), conn = db } = {}) {
  const next = await routeDate({ technicianId, now, conn });
  const date = day && day >= etDateString(now) ? day : next;
  const isNext = date === next;
  const [trucks, visits] = await Promise.all([
    truckKit.trucksOverview(conn, { technicianId }),
    openVisits(conn, technicianId).where({ scheduled_date: date }),
  ]);
  const holders = [...new Set([...trucks.map((truck) => truck.technician_id), ...visits.map((visit) => visit.technician_id)].filter(Boolean))];
  const { addedStops } = require('./truck-stops');
  const [gas, missingGateCodes, waiting, added, water, stock] = await Promise.all([isNext ? gasByTechnician(holders, { conn, now }) : {}, visitsMissingGateCode(visits, conn), isNext ? pickups({ conn, now }) : [], addedStops({ technicianId, date, ahead: isNext, now, conn }), sprayWater(holders, { conn, date }), isNext ? truckStock(trucks, conn) : null]);
  return { date, trucks: await Promise.all(trucks.map((truck) => truckRow(truck, { conn, date }))), gas, missingGateCodes, water, stock, gearPhotos: gearPhotos(), pickups: waiting, addedStops: added, gasPrices: require('./gas-stations').available() };
}

module.exports = { truckDay, readPickups, gasByTechnician, _test: { gasOf, visitsMissingGateCode, resetGas: () => { gasRead = null; } } };
