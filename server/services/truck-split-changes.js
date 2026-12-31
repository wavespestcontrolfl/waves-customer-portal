/**
 * What changes stock per truck (truck-split.js): the start with a second truck, and the office's stock form.
 */
const db = require('../models/db');
const logger = require('./logger');
const operations = require('./inventory-operations');
const truckStock = require('./truck-stock');
const { lockTruck } = require('./truck-kit');
const { workingTrucks, splitTrucks, splitOf } = require('./truck-split');

const START_LOCK = 'truck-split:start';
const round4 = (n) => Number(Number(n).toFixed(4));
const refuse = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code, isOperational: true });

// The locks Equipment takes to give a truck to someone else.
async function holdStill(trx, trucks) {
  for (const truckId of trucks.map((truck) => truck.truckId).sort()) await lockTruck(trx, truckId);
}

async function firstToUseStock(conn, trucks) {
  const row = await conn('product_inventory_movements').where({ movement_type: 'usage' })
    .whereIn('technician_id', trucks.map((truck) => truck.technicianId)).orderBy('created_at').first('technician_id');
  return trucks.find((truck) => truck.technicianId === row?.technician_id) || trucks[0];
}

/**
 * Starts the split the first time two trucks are in use, and never again. Waits for nobody: a product a visit is taking
 * from right now makes this try fail, and the next one (every five minutes, scheduler.js) starts it.
 */
async function startTrucks(conn = db) {
  if ((await workingTrucks(conn)).length < 2 || await truckStock.trucksStartedAt(conn)) return false;
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [START_LOCK]);
    await operations.lockCatalogCreate(trx); // a product being added with stock is in the start, or refused
    if (await truckStock.trucksStartedAt(trx)) return false;
    await holdStill(trx, await workingTrucks(trx));
    const trucks = await workingTrucks(trx);
    if (trucks.length < 2) return false; // one was given up while this waited
    const first = await firstToUseStock(trx, trucks);
    // Every product, as one with none can be getting its first delivery right now.
    const catalog = await trx('products_catalog').orderBy('id').forUpdate().noWait().select('id', 'inventory_unit', 'inventory_on_hand');
    const stocked = catalog.filter((product) => product.inventory_unit && Number(product.inventory_on_hand));
    // Nothing in stock at all: one row still marks the start, so the first delivery is asked about.
    const products = stocked.length ? stocked : catalog.filter((product) => product.inventory_unit).slice(0, 1);
    if (!products.length) return false;
    await trx('product_inventory_movements').insert(products.map((product) => ({
      product_id: product.id, technician_id: first.technicianId, movement_type: 'truck_count',
      quantity: product.inventory_on_hand ?? 0, unit: product.inventory_unit,
      stock_before: product.inventory_on_hand, stock_after: product.inventory_on_hand,
      metadata: { source: truckStock.OPENING_SOURCE, truckId: first.truckId, roster: truckStock.rosterOf(trucks) },
    })));
    await require('./audit-log').recordAuditEvent({
      actor_type: 'system', action: 'inventory.trucks_started', resource_type: 'technician', resource_id: first.technicianId,
      metadata: { truckId: first.truckId, products: products.length }, critical: true, trx,
    });
    return true;
  });
}

/** The same, for a caller that carries on whatever happens. */
const tryStartTrucks = () => startTrucks().catch((err) => {
  logger.warn(`[truck-split] not started, the next run tries again: ${err.code || err.message}`);
  return false;
});

const trucksChanged = () => refuse('The trucks changed. Check the amounts and send it again.', 409, 'trucks_changed');

// The trucks as they are now, held still before the product is, as in recordTruckCount.
async function lockedSplit(trx) {
  const seen = await splitTrucks(trx);
  if (seen) await holdStill(trx, seen.trucks);
  return seen && splitTrucks(trx);
}

const lockProduct = async (trx, id) => {
  const product = await trx('products_catalog').where({ id }).forUpdate().first();
  if (!product) throw refuse('Product not found', 404, 'product_not_found');
  return product;
};

// What a count leaves of a gap no truck explains: what it finds on this truck, or finds missing, comes out of it.
const gapLeft = (gap, change) => (gap > 0 ? Math.max(0, gap - Math.max(0, change)) : Math.min(0, gap - Math.min(0, change)));

// A count of one truck. The other trucks are left alone and the company total becomes what the trucks hold together.
async function countTruck(trx, { product, input, truck, options }) {
  const { trucks, waiting, loose } = (await splitOf([product], trx)).get(product.id);
  if (waiting) throw refuse('Stock came in with no truck named. Pick its truck under Movement History first, then count.', 409, 'restock_needs_truck');
  operations.checkAdjustment(product, input, options);
  const saveCount = (counted, metadata) => truckStock.saveTruckCount(trx, { metadata, technicianId: truck.technicianId, truckId: truck.truckId, product: counted, quantity: input.setTotal, actor: { id: options.actorId, role: 'admin' } });
  const rest = trucks.filter((other) => other.technicianId !== truck.technicianId);
  const { raw } = trucks.find((one) => one.technicianId === truck.technicianId);
  // The gap stays in the total until every truck is counted, as any of them can hold it (truckStock.jsx shows the same before saving).
  const gap = rest.every((other) => other.settled) ? 0 : gapLeft(loose, input.setTotal - (raw || 0));
  const total = rest.reduce((sum, other) => sum + other.raw, input.setTotal + gap);
  // Another truck's amount cannot be told, or it used more than all of them hold: the total stays as it is, with its
  // below-zero alert, until that truck is counted too. The same when this truck's could not be told, as the gap could not either.
  if (total < 0 || rest.some((other) => other.raw == null || (raw == null && !other.settled))) {
    const id = await saveCount(product, options.extraMetadata);
    return { success: true, product, movement: await trx('product_inventory_movements').where({ id }).first() };
  }
  // The total takes their counts in, so a visit done before one of them and closed later is not taken off it again.
  const otherTrucksCountedAt = Object.fromEntries(rest.filter((other) => other.countedAt).map((other) => [other.technicianId, other.countedAt]));
  const saved = await operations.adjustStock(product.id, { ...input, setTotal: round4(total) }, {
    ...options, extraMetadata: { ...options.extraMetadata, truckId: truck.truckId, truckQuantity: input.setTotal, ...(!gap && { roster: truckStock.rosterOf(trucks) }), otherTrucksCountedAt, countedAt: new Date().toISOString() },
  });
  await saveCount(saved.product);
  return saved;
}

/** The office's stock form: as it always was with one truck; with more, every change names the truck it is for. */
async function adjustForOffice(productId, { technicianId, ...input }, options = {}) {
  return db.transaction(async (trx) => {
    const split = await lockedSplit(trx);
    // A form opened with two trucks and sent after one of them stopped: its count is of a truck, not of everything.
    if (!split && technicianId) throw trucksChanged();
    if (!split) return operations.adjustStock(productId, input, { ...options, trx });
    const truck = split.trucks.find((row) => row.technicianId === technicianId);
    if (!truck) throw trucksChanged(); // or the form was opened before the second truck
    const product = await lockProduct(trx, productId);
    const key = operations.idempotencyOf({ ...input, technicianId }, options);
    const replay = await operations.savedAdjustment(trx, product, key);
    if (replay) return replay;
    const named = { ...options, trx, technicianId, idempotencyKey: undefined, extraMetadata: key || {} };
    if (input.setTotal === undefined) return operations.adjustStock(productId, input, { ...named, extraMetadata: { ...key, truckChange: true } });
    if (typeof input.setTotal !== 'number' || !(input.setTotal >= 0)) throw refuse('A count must be zero or more', 400, 'invalid_input');
    return countTruck(trx, { product, input, truck, options: named });
  });
}

/** Moves stock from one truck to another; the company total does not change. A repeat send of one draft moves it once. */
async function moveBetweenTrucks(productId, input, options = {}) {
  return db.transaction(async (trx) => {
    const split = await lockedSplit(trx);
    if (!split && await truckStock.trucksStartedAt(trx)) throw trucksChanged();
    const working = (id) => split.trucks.some((truck) => truck.technicianId === id);
    if (split && !(working(input.fromTechnicianId) && working(input.toTechnicianId))) throw trucksChanged();
    const key = operations.idempotencyOf(input, options);
    const replay = await operations.savedAdjustment(trx, await lockProduct(trx, productId), key);
    return replay || operations.recordGarageTechTransfer(productId, input, { ...options, trx, extraMetadata: key });
  });
}

module.exports = { startTrucks, tryStartTrucks, adjustForOffice, moveBetweenTrucks };
