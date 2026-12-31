/**
 * When a truck is low (owner 2026-12-30), once the stock is split (truck-split.js): at or under the mark the office typed for
 * that truck, else what that technician's visits booked in the next 7 days take. The company's own mark is never copied to a
 * truck: a full bottle would read low. A product a technician has no visit for has no mark.
 */
const db = require('../models/db');
const { splitTrucks, splitOf } = require('./truck-split');
const { currentStockOutlook } = require('./procurement/stock-outlook');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('./inventory-units');

const refuse = (message) => Object.assign(new Error(message), { statusCode: 400, code: 'invalid_truck_limit', isOperational: true });
// To four decimals, as a truck's amount is kept. None is none in any unit; the conversion has no answer for it.
const inStockUnit = (quantity, unit, product) => {
  const same = Number(quantity) === 0 || normalizeInventoryUnit(unit) === normalizeInventoryUnit(product.inventory_unit);
  const amount = same ? Number(quantity) : convertInventoryQuantity(Number(quantity), unit, product.inventory_unit);
  return amount == null ? null : Number(amount.toFixed(4));
};

async function typedMarks(conn, products) {
  const rows = await conn('truck_stock_limits').whereIn('product_id', products.map((product) => product.id)).select('technician_id', 'product_id', 'low_at', 'unit');
  return new Map(rows.map((row) => [`${row.technician_id}:${row.product_id}`, row]));
}

// A product the company keeps no count of has none on a truck either, unless one was counted there: "Not counted", never "0 left".
const isKept = (product, truck) => truck.amount > 0 || Boolean(truck.countedAt || product.inventory_unit && product.inventory_on_hand != null);

// `held` is what the truck had when its visits were read: a visit finished since is still in `need`, so the larger of the two counts.
function withMark(truck, product, typed, booked) {
  const typedLowAt = typed ? inStockUnit(typed.low_at, typed.unit, product) : null;
  const need = booked ? inStockUnit(booked.need, booked.unit, product) : null;
  const suggestedLowAt = need > 0 ? need : null;
  const lowAt = typedLowAt ?? suggestedLowAt;
  const held = booked?.held == null ? 0 : inStockUnit(booked.held, booked.unit, product) ?? 0;
  const has = typedLowAt == null ? Math.max(truck.amount, held) : truck.amount;
  return { ...truck, typedLowAt, suggestedLowAt, lowAt, low: isKept(product, truck) && !truck.countIt && lowAt != null && has <= lowAt };
}

// The booked visits take many seconds to read after a restart, too long to hold a page or a job card for: until then a truck
// shows no suggested mark. The bell waits for them (truck-bell-kinds.js).
/** splitOf(), with each truck's { typedLowAt, suggestedLowAt, lowAt, low }. `products`: products_catalog rows, as splitOf reads them. */
async function splitWithMarks(products, conn = db) {
  const splits = await splitOf(products, conn);
  if (!splits.size) return splits;
  const [typed, outlook] = await Promise.all([typedMarks(conn, products), currentStockOutlook()]);
  for (const product of products) {
    const split = splits.get(product.id);
    const entry = outlook?.get(String(product.id));
    const booked = (id) => entry?.byTechnician?.[id] && { ...entry.byTechnician[id], unit: entry.unit };
    split.trucks = split.trucks.map((truck) => withMark(truck, product, typed.get(`${truck.technicianId}:${product.id}`), booked(truck.technicianId)));
  }
  return splits;
}

/**
 * What a technician may see of the stock once it is split: their own truck, Map(product id -> { amount, low }). Null with one
 * truck, when the company's number is theirs. A technician with no truck gets no amounts, never someone else's.
 */
async function ownTruck(technicianId, products, conn = db) {
  const splits = await splitWithMarks(products, conn);
  if (!splits.size) return null;
  // One that has to be counted has no amount to go by either.
  const own = (product) => splits.get(product.id).trucks.find((truck) => truck.technicianId === technicianId && !truck.countIt && isKept(product, truck));
  return new Map(products.map((product) => [product.id, own(product) || { amount: null, low: false }]));
}

/**
 * Catalog rows with the stock of that technician's truck in place of the company's. As they came with one truck, or no technician.
 * The mark is there only when the truck is low: withMark has judged it, and the amount against the mark alone would say otherwise.
 */
async function withOwnStock(technicianId, products, conn = db) {
  const own = technicianId ? await ownTruck(technicianId, products, conn) : null;
  return own ? products.map((product) => {
    const { amount, low, lowAt } = own.get(product.id);
    return { ...product, inventory_on_hand: amount, low_stock_threshold: low ? lowAt : null };
  }) : products;
}

/**
 * Catalog rows for the close-out forms, which hold what /complete would refuse: with two trucks a technician's amount is their
 * own truck's, 0 only when the company has none (then /complete refuses), and low by their own truck. One the company still has
 * and their truck does not is a trace above 0, so the forms neither hold it nor prefer it, and an empty truck reads low. No form shows the amount.
 */
const TRACE = 0.0001;
async function withStockSigns(technicianId, products, conn = db) {
  const own = await ownTruck(technicianId, products, conn);
  const sign = ({ id, inventory_on_hand: onHand }) => (onHand == null ? null : Number(onHand) > 0 ? own.get(id).amount || TRACE : 0);
  const isLow = ({ low, amount }) => low || amount === 0;
  return own ? products.map((product) => ({ ...product, inventory_on_hand: sign(product), low_stock_threshold: isLow(own.get(product.id)) ? sign(product) : 0 })) : products;
}

/** What a close-out form is sent, its products read by withStockSigns when a technician opened it. `context`: anything with `products`. */
async function closeoutStock(req, context) {
  if (req.techRole === 'admin' || !context.products?.length) return context;
  return { ...context, products: await withStockSigns(req.technicianId, context.products) };
}

// A lawn plan's short product says the company's amount. Its code stays: the completion form gates on it.
const shortStockText = (notice) => `${notice.productName || 'A product'}: not enough on hand for this visit.`;
const withoutAmounts = (notices) => (Array.isArray(notices)
  ? notices.map((notice) => (notice?.code === 'inventory_insufficient_stock' ? { ...notice, message: shortStockText(notice) } : notice))
  : notices);

const stocked = (conn) => conn('products_catalog').select('id', 'name', 'active', 'inventory_unit', 'inventory_on_hand');

/** Each truck that is low: [{ product, truck }], none with one truck. */
async function lowTrucks(conn = db) {
  if (!await splitTrucks(conn)) return [];
  const products = await stocked(conn).whereRaw('active IS NOT FALSE');
  const splits = await splitWithMarks(products, conn);
  return products.flatMap((product) => (splits.get(product.id)?.trucks || []).filter(({ low }) => low).map((truck) => ({ product, truck })));
}

const lowTruckIds = async (conn = db) => [...new Set((await lowTrucks(conn)).map(({ product }) => product.id))];

/** The ids behind a technician's own In Stock and Low Stock, or null with one truck: { in: [id], low: [id] }. */
async function ownTruckIds(technicianId, conn = db) {
  if (!await splitTrucks(conn)) return null;
  const products = await stocked(conn).where('tech_selectable', true);
  const own = await ownTruck(technicianId, products, conn);
  if (!own) return { in: [], low: [] };
  // One no longer in use is still in stock while a truck has some, and never low.
  const idsWhere = (test) => products.filter((product) => test(own.get(product.id), product)).map(({ id }) => id);
  return { in: idsWhere(({ amount }) => amount > 0), low: idsWhere(({ low }, { active }) => low && active !== false) };
}

/** Saves the marks the office typed, if any: { technicianId, lowAt } each; no amount goes back to the suggested one. Under the product's lock. */
async function saveMarks(trx, product, marks, actorId) {
  if (marks === undefined) return;
  if (!Array.isArray(marks)) throw refuse('Send a list of low marks.');
  const { trucks = [] } = (await splitOf([product], trx)).get(product.id) || {};
  for (const mark of marks) {
    const { technicianId, lowAt } = mark || {};
    if (!trucks.some((truck) => truck.technicianId === technicianId)) throw refuse('Pick a truck that is in use.');
    // Only a null clears one: a limit left out of the request is refused.
    if (lowAt !== null && !(typeof lowAt === 'number' && lowAt >= 0 && lowAt < 1e8)) throw refuse('A low mark must be a number, zero or more.');
    if (lowAt != null && !product.inventory_unit) throw refuse('Set the stock unit first.');
    const key = { technician_id: technicianId, product_id: product.id };
    if (lowAt == null) await trx('truck_stock_limits').where(key).del();
    else await trx('truck_stock_limits').insert({ ...key, low_at: lowAt, unit: product.inventory_unit, set_by: actorId }).onConflict(['technician_id', 'product_id']).merge(['low_at', 'unit', 'set_by']);
  }
  await require('./audit-log').recordAuditEvent({
    actor_type: 'admin', actor_id: actorId, action: 'inventory.truck_limits', resource_type: 'product', resource_id: product.id, metadata: { marks }, critical: true, trx,
  });
}

module.exports = { splitWithMarks, lowTrucks, lowTruckIds, ownTruck, ownTruckIds, withOwnStock, withStockSigns, closeoutStock, shortStockText, withoutAmounts, saveMarks };
