/**
 * What is on each truck, worked out from the stock ledger (product_inventory_movements).
 *
 * Someone counts a product on a truck once. From then on its amount follows what the ledger already records for that
 * technician: purchases, garage transfers in and out, losses, and what their visits used. A count changes no company
 * stock (stock_before = stock_after), like a garage transfer. Nothing is guessed: a product never counted on this truck,
 * counted while the technician had another truck, or moved in a unit that does not convert has no amount.
 *
 * Once a second truck has started (truck-split.js) every truck is known: one never counted began at zero that day, and an
 * amount stays with its technician when they change trucks.
 */
const db = require('../models/db');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('./inventory-units');
const { isCountCorrection, usedBeforeCount } = require('./inventory-count-guard');
const { lockTruck, truckForTechnician } = require('./truck-kit');

const MOVES = ['restock', 'usage', 'damaged_lost', 'correction', 'tech_transfer'];
const MAX_COUNT = 100000;
const OPENING_SOURCE = 'truck_opening';
const same = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
const refuse = (message, status = 400) => Object.assign(new Error(message), { status, isOperational: true });

// A signed amount in the product's own unit, or null when the units do not convert.
function inUnit(amount, from, to) {
  if (!amount) return 0;
  const converted = convertInventoryQuantity(Math.abs(amount), from, to);
  return converted == null ? null : Math.sign(amount) * converted;
}

const isCounted = (count) => Boolean(count.metadata) && count.metadata.source !== OPENING_SOURCE;

// What one ledger row did to this technician's truck, in the row's unit. A count of the company's shelf did nothing to it.
function changeOf(move, technicianId) {
  const quantity = Number(move.quantity);
  if (move.movement_type === 'tech_transfer') {
    return (same(move.technician_id, technicianId) ? quantity : 0) - (same(move.metadata?.fromTechnicianId, technicianId) ? quantity : 0);
  }
  if (!same(move.technician_id, technicianId) || isCountCorrection(move)) return 0;
  return ['restock', 'correction'].includes(move.movement_type) ? quantity : -Math.abs(quantity);
}

// Use the company total never lost, because an earlier count had it already (inventory-count-guard.js stockHoldFor).
const inCountBefore = (move, at) => Boolean(move.metadata?.stockUnchanged) && new Date(move.metadata.countedAt) <= at;

// A row's own time to the microsecond, in milliseconds: a Date cannot tell two rows of one millisecond apart.
const at = (conn) => conn.raw('extract(epoch from m.created_at) * 1000 as at');

// The count already has a visit done before it, even when that visit is closed out afterwards. The start of a second truck
// is no count: it took over the company's number, which such a visit still has to come off, unless it never came off that.
const isAfter = (move, count) => Number(move.at) > Number(count.at) && !inCountBefore(move, count.created_at)
  && !(isCounted(count) && move.scheduled_service_id && usedBeforeCount({ scheduledService: move, serviceRecord: move }, { countedAt: count.created_at }));

// Below zero when more was used than the truck was known to hold.
function amountNow(count, moves) {
  const changes = moves.filter((move) => move.product_id === count.product_id && isAfter(move, count))
    .map((move) => inUnit(changeOf(move, count.technician_id), move.unit, count.inventory_unit));
  const start = inUnit(Number(count.quantity), count.unit, count.inventory_unit);
  if (start == null || changes.includes(null)) return null;
  return Number(changes.reduce((sum, change) => sum + change, start).toFixed(4));
}

// The newest count of each product by each technician. `since`: a count from before the second truck started is history.
function latestCounts(conn, technicianIds, { productIds, since } = {}) {
  return conn('product_inventory_movements as m').join('products_catalog as p', 'p.id', 'm.product_id')
    .where({ 'm.movement_type': 'truck_count' }).whereIn('m.technician_id', technicianIds)
    .modify((q) => { if (productIds) q.whereIn('m.product_id', productIds); if (since) q.where('m.created_at', '>=', since); })
    .distinctOn('m.technician_id', 'm.product_id').orderBy(['m.technician_id', 'm.product_id', { column: 'm.created_at', order: 'desc' }])
    .select('m.technician_id', 'm.product_id', 'm.quantity', 'm.unit', 'm.created_at', at(conn), 'm.metadata', 'p.name', 'p.inventory_unit', 'p.active');
}

// `fromStart`: what the truck began with, and nothing came in since.
const isUntouched = (count, moves) => count.metadata?.source === OPENING_SOURCE
  && !moves.some((move) => move.product_id === count.product_id && changeOf(move, count.technician_id) > 0);
const amountRows = (counts, moves) => counts.map((count) => ({ technicianId: count.technician_id, productId: count.product_id, name: count.name,
  unit: count.inventory_unit, amount: amountNow(count, moves), fromStart: isUntouched(count, moves), roster: count.metadata?.roster,
  countedAt: isCounted(count) ? count.created_at : null }));

/** When the second truck started, or null. Set once, by the opening rows of truck-split.js. */
async function trucksStartedAt(conn = db) {
  const row = await conn('product_inventory_movements').where({ movement_type: 'truck_count' })
    .whereRaw("metadata->>'source' = ?", [OPENING_SOURCE]).min('created_at as at').first();
  return row?.at || null;
}

// Counts that left nothing unexplained (truck-split-changes.js), newest first: a technician with no truck then held none.
const fullCounts = (conn, productIds, since) => conn('product_inventory_movements as m').where({ 'm.movement_type': 'correction' }).whereIn('m.product_id', productIds)
  .where('m.created_at', '>=', since).whereRaw("m.metadata->'roster' IS NOT NULL").orderBy('m.created_at', 'desc').select('m.product_id', 'm.created_at', at(conn), 'm.metadata');

// One row per technician and product, counted or not. A truck nobody counted held none when the second truck started, or, for a
// technician who was away since, at the last full count.
async function startedCounts(conn, technicianIds, products, startedAt) {
  const productIds = products.map((product) => product.id);
  const full = await fullCounts(conn, productIds, startedAt);
  const start = { created_at: startedAt, at: startedAt.getTime() };
  const away = (technicianId, productId) => full.find((row) => row.product_id === productId && !row.metadata.roster.includes(technicianId)) || start;
  const counted = (await latestCounts(conn, technicianIds, { productIds, since: startedAt }))
    .filter((row) => Number(row.at) >= Number(away(row.technician_id, row.product_id).at));
  const key = (technicianId, productId) => `${technicianId}:${productId}`;
  const have = new Map(counted.map((row) => [key(row.technician_id, row.product_id), row]));
  return products.flatMap((product) => technicianIds.map((technicianId) => {
    const { created_at, at: time } = away(technicianId, product.id);
    return have.get(key(technicianId, product.id))
      || { technician_id: technicianId, product_id: product.id, quantity: 0, unit: product.inventory_unit, created_at, at: time, name: product.name, inventory_unit: product.inventory_unit };
  }));
}

/**
 * Each technician's amount of each product since the second truck started: [{ technicianId, productId, name, unit, amount,
 * countedAt }], `countedAt` null until someone counts it on that truck.
 * `amount` is below zero when more was used than the truck was known to hold, and null when its units do not convert.
 * `products`: products_catalog rows { id, name, inventory_unit }.
 */
async function amountsSinceStart({ technicianIds, products, startedAt }, conn = db) {
  const stocked = products.filter((product) => product.inventory_unit);
  if (!technicianIds.length || !stocked.length) return [];
  const counts = await startedCounts(conn, technicianIds, stocked, startedAt);
  const moves = await movesSince(conn, counts);
  return amountRows(counts, moves);
}

// A corrected product line (visit-late-products.js) puts back just what it took: a count between the two has only the first of them.
const NOT_LATE = "metadata->>'source' IS DISTINCT FROM 'late_products'";

// Rows since the oldest of those counts. One that was undone, and the row that undid it, never happened to the truck.
function movesSince(conn, counts) {
  return conn('product_inventory_movements as m')
    .leftJoin('scheduled_services as ss', 'ss.id', 'm.scheduled_service_id').leftJoin('service_records as sr', 'sr.id', 'm.service_record_id')
    .whereIn('m.product_id', [...new Set(counts.map((count) => count.product_id))]).whereIn('m.movement_type', MOVES)
    .where('m.created_at', '>=', new Date(Math.min(...counts.map((count) => count.created_at.getTime()))))
    .whereRaw(`NOT (m.metadata->>'undoOfMovementId' IS NOT NULL AND m.${NOT_LATE})`)
    .whereRaw("NOT EXISTS (SELECT 1 FROM product_inventory_movements u WHERE u.product_id = m.product_id AND u.metadata->>'undoOfMovementId' = m.id::text AND u." + NOT_LATE + ')')
    .select('m.product_id', 'm.technician_id', 'm.movement_type', 'm.quantity', 'm.unit', 'm.metadata', 'm.created_at', at(conn), 'm.scheduled_service_id',
      'ss.arrived_at', 'ss.check_in_time', 'ss.actual_start_time', 'ss.scheduled_date', 'sr.started_at', 'sr.service_date');
}

// One truck: only what was counted on it, while its technician still has it.
async function heldSinceCount(conn, truckOf) {
  const counts = (await latestCounts(conn, [...truckOf.keys()])).filter((row) => row.active && isCounted(row) && same(row.metadata?.truckId, truckOf.get(row.technician_id)));
  if (!counts.length) return [];
  const moves = await movesSince(conn, counts);
  return amountRows(counts, moves);
}

// Two trucks: everything on one, without the products it never had. A zero someone counted stays, so it can be counted again.
async function heldSinceStart(conn, truckOf, startedAt) {
  const products = await conn('products_catalog').where('active', true).select('id', 'name', 'inventory_unit');
  return (await amountsSinceStart({ technicianIds: [...truckOf.keys()], products, startedAt }, conn)).filter(({ amount, countedAt }) => amount !== 0 || countedAt);
}

/** Technician id -> what is on their truck: [{ productId, name, amount, unit }], by name. `trucks`: [{ id, technicianId }]. */
async function stockOnTrucks(trucks, conn = db) {
  const held = trucks.filter((truck) => truck.technicianId);
  const truckOf = new Map(held.filter((truck) => held.filter((other) => other.technicianId === truck.technicianId).length === 1)
    .map((truck) => [truck.technicianId, truck.id]));
  if (!truckOf.size) return {};
  const split = await require('./truck-split').splitTrucks(conn);
  const rows = split ? await heldSinceStart(conn, truckOf, split.startedAt) : await heldSinceCount(conn, truckOf);
  const stock = {};
  for (const { technicianId, productId, name, amount, unit, fromStart } of rows) {
    if (amount != null) (stock[technicianId] ||= []).push({ productId, name, amount: Math.max(0, amount), unit: unit.replace(/_/g, ' '), ...(fromStart && { fromStart }) });
  }
  for (const items of Object.values(stock)) items.sort((a, b) => a.name.localeCompare(b.name));
  return stock;
}

// Who had the trucks at a count. A count from before a truck changed hands does not say where the last driver's stock is (truck-split.js).
const rosterOf = (trucks) => trucks.map((truck) => truck.technicianId).sort();

// The count row and its audit row, under the product lock its caller holds.
async function saveTruckCount(trx, { technicianId, truckId, product, quantity, actor, metadata }) {
  const roster = rosterOf(await require('./truck-split').workingTrucks(trx));
  const [movement] = await trx('product_inventory_movements').insert({
    product_id: product.id, technician_id: technicianId, movement_type: 'truck_count', quantity, unit: product.inventory_unit,
    stock_before: product.inventory_on_hand, stock_after: product.inventory_on_hand,
    metadata: { source: 'truck_count', truckId, roster, countedBy: actor.id, ...metadata },
  }).returning('id');
  await require('./audit-log').recordAuditEvent({
    actor_type: actor.role === 'admin' ? 'admin' : 'technician', actor_id: actor.id, action: 'inventory.truck_count',
    resource_type: 'product_inventory_movement', resource_id: movement.id,
    metadata: { productId: product.id, technicianId, truckId, quantity, unit: product.inventory_unit }, critical: true, trx,
  });
  return movement.id;
}

/**
 * Saves how much of a product is on `truckId` now, in the product's own unit, while that technician still has it. Company stock
 * does not change, so unlike the office's count (truck-split-changes.js) it never waits for the office to say which truck a
 * delivery went to: a technician in the field is not held up by it.
 */
async function recordTruckCount({ technicianId, truckId, productId, quantity, unit, actor }, conn = db) {
  if (typeof quantity !== 'number' || !(quantity >= 0 && quantity <= MAX_COUNT)) throw refuse('Enter how much is on the truck.');
  return conn.transaction(async (trx) => {
    await lockTruck(trx, truckId); // the lock Equipment takes to give the truck to someone else
    const truck = await truckForTechnician(technicianId, trx).catch((err) => { throw err.code === 'ambiguous_truck' ? refuse(err.message, 409) : err; });
    if (!truck) throw refuse('No truck is assigned to this technician.', 409);
    if (!same(truck.id, truckId)) throw refuse('This technician has another truck now. Reload and count again.', 409);
    const product = await trx('products_catalog').where({ id: productId, active: true }).forUpdate().first('id', 'inventory_unit', 'inventory_on_hand');
    if (!product) throw refuse('Product not found.', 404);
    if (!unitDefinition(product.inventory_unit) || normalizeInventoryUnit(unit) !== normalizeInventoryUnit(product.inventory_unit)) {
      throw refuse('The unit for this product changed. Reload and count it again.', 409);
    }
    return { id: await saveTruckCount(trx, { technicianId, truckId: truck.id, product, quantity, actor }) };
  });
}

module.exports = { OPENING_SOURCE, rosterOf, stockOnTrucks, recordTruckCount, saveTruckCount, trucksStartedAt, amountsSinceStart };
