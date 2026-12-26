/**
 * What is on each truck, worked out from the stock ledger (product_inventory_movements).
 *
 * Someone counts a product on a truck once. From then on its amount follows what the ledger already records for that
 * technician: purchases, garage transfers in and out, losses, and what their visits used. A count changes no company
 * stock (stock_before = stock_after), like a garage transfer. Nothing is guessed: a product never counted on this truck,
 * counted while the technician had another truck, or moved in a unit that does not convert has no amount.
 */
const db = require('../models/db');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('./inventory-units');
const { isCountCorrection, usedBeforeCount } = require('./inventory-count-guard');
const { lockTruck, truckForTechnician } = require('./truck-kit');

const MOVES = ['restock', 'usage', 'damaged_lost', 'correction', 'tech_transfer'];
const MAX_COUNT = 100000;
const same = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
const refuse = (message, status = 400) => Object.assign(new Error(message), { status, isOperational: true });

// A signed amount in the product's own unit, or null when the units do not convert.
function inUnit(amount, from, to) {
  if (!amount) return 0;
  const converted = convertInventoryQuantity(Math.abs(amount), from, to);
  return converted == null ? null : Math.sign(amount) * converted;
}

// What one ledger row did to this technician's truck, in the row's unit. A count of the company's shelf did nothing to it.
function changeOf(move, technicianId) {
  const quantity = Number(move.quantity);
  if (move.movement_type === 'tech_transfer') {
    return (same(move.technician_id, technicianId) ? quantity : 0) - (same(move.metadata?.fromTechnicianId, technicianId) ? quantity : 0);
  }
  if (!same(move.technician_id, technicianId) || isCountCorrection(move)) return 0;
  return ['restock', 'correction'].includes(move.movement_type) ? quantity : -Math.abs(quantity);
}

// The count already has a visit done before it, even when that visit is closed out afterwards.
const isAfter = (move, count) => move.created_at > count.created_at && !(move.scheduled_service_id
  && usedBeforeCount({ scheduledService: move, serviceRecord: move }, { countedAt: count.created_at }));

function amountNow(count, moves) {
  const changes = moves.filter((move) => move.product_id === count.product_id && isAfter(move, count))
    .map((move) => inUnit(changeOf(move, count.technician_id), move.unit, count.inventory_unit));
  const start = inUnit(Number(count.quantity), count.unit, count.inventory_unit);
  if (start == null || changes.includes(null)) return null;
  return Number(Math.max(0, changes.reduce((sum, change) => sum + change, start)).toFixed(4));
}

// The newest count of each product by each technician, kept only while they have the truck it was taken on.
async function latestCounts(conn, truckOf) {
  const rows = await conn('product_inventory_movements as m').join('products_catalog as p', 'p.id', 'm.product_id')
    .where({ 'm.movement_type': 'truck_count', 'p.active': true }).whereIn('m.technician_id', [...truckOf.keys()])
    .distinctOn('m.technician_id', 'm.product_id').orderBy(['m.technician_id', 'm.product_id', { column: 'm.created_at', order: 'desc' }])
    .select('m.technician_id', 'm.product_id', 'm.quantity', 'm.unit', 'm.created_at', 'm.metadata', 'p.name', 'p.inventory_unit');
  return rows.filter((row) => same(row.metadata?.truckId, truckOf.get(row.technician_id)));
}

// Rows since the oldest of those counts. One that was undone, and the row that undid it, never happened to the truck.
function movesSince(conn, counts) {
  return conn('product_inventory_movements as m')
    .leftJoin('scheduled_services as ss', 'ss.id', 'm.scheduled_service_id').leftJoin('service_records as sr', 'sr.id', 'm.service_record_id')
    .whereIn('m.product_id', [...new Set(counts.map((count) => count.product_id))]).whereIn('m.movement_type', MOVES)
    .where('m.created_at', '>=', new Date(Math.min(...counts.map((count) => count.created_at.getTime()))))
    .whereRaw("m.metadata->>'undoOfMovementId' IS NULL")
    .whereRaw("NOT EXISTS (SELECT 1 FROM product_inventory_movements u WHERE u.product_id = m.product_id AND u.metadata->>'undoOfMovementId' = m.id::text)")
    .select('m.product_id', 'm.technician_id', 'm.movement_type', 'm.quantity', 'm.unit', 'm.metadata', 'm.created_at', 'm.scheduled_service_id',
      'ss.arrived_at', 'ss.check_in_time', 'ss.actual_start_time', 'ss.scheduled_date', 'sr.started_at', 'sr.service_date');
}

/** Technician id -> what is on their truck: [{ productId, name, amount, unit }], by name. `trucks`: [{ id, technicianId }]. */
async function stockOnTrucks(trucks, conn = db) {
  const held = trucks.filter((truck) => truck.technicianId);
  const truckOf = new Map(held.filter((truck) => held.filter((other) => other.technicianId === truck.technicianId).length === 1)
    .map((truck) => [truck.technicianId, truck.id]));
  const counts = truckOf.size ? await latestCounts(conn, truckOf) : [];
  if (!counts.length) return {};
  const moves = await movesSince(conn, counts);
  const stock = {};
  for (const count of counts) {
    const amount = amountNow(count, moves);
    if (amount == null) continue;
    (stock[count.technician_id] ||= []).push({ productId: count.product_id, name: count.name, amount, unit: count.inventory_unit.replace(/_/g, ' ') });
  }
  for (const items of Object.values(stock)) items.sort((a, b) => a.name.localeCompare(b.name));
  return stock;
}

/** Saves how much of a product is on `truckId` now, in the product's own unit, while that technician still has it. Company stock does not change. */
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
    const [movement] = await trx('product_inventory_movements').insert({
      product_id: product.id, technician_id: technicianId, movement_type: 'truck_count', quantity, unit: product.inventory_unit,
      stock_before: product.inventory_on_hand, stock_after: product.inventory_on_hand, created_at: trx.raw('clock_timestamp()'),
      metadata: { source: 'truck_count', truckId: truck.id, countedBy: actor.id },
    }).returning('id');
    await require('./audit-log').recordAuditEvent({
      actor_type: actor.role === 'admin' ? 'admin' : 'technician', actor_id: actor.id, action: 'inventory.truck_count',
      resource_type: 'product_inventory_movement', resource_id: movement.id,
      metadata: { productId: product.id, technicianId, truckId: truck.id, quantity, unit: product.inventory_unit }, critical: true, trx,
    });
    return { id: movement.id };
  });
}

module.exports = { stockOnTrucks, recordTruckCount };
