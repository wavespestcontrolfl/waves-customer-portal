/**
 * purchase-receipts/order-list-close.js: a line on the shared order list comes off by itself once the supplier's
 * invoices show it was bought. One rule (stockInSinceAsked), two callers:
 *   - the invoice lane, right after an invoice line added its stock (settleOrderListLine, receipt-processor.js);
 *   - the Bought button, when the invoice got here first (restockActionPlan, inventory-operations.js).
 * Either way the request becomes 'received' and no stock moves: the invoice line already added it.
 *
 * The rule: what the invoices brought since the ask adds up to what was asked for. An invoice counts by the day
 * printed on it, not by when it reached us (two of three arrive around midnight). A later day than the ask counts.
 * The same day counts once a person tapped Bought, because the product may have been bought before it was asked for.
 * An earlier day, or an invoice with no readable day, never counts, nor does stock that was in before an earlier line
 * for the product was done: that line used it. Short of that the line stays on the list and the request says what came
 * in (metadata.cameIn).
 *
 * Left to a person: a product with two live requests, and a request with an automatic order behind it (that order's
 * own invoice closes it: siteone-request-close.js).
 */
const { LIVE_RESTOCK_STATUSES, exceptDrafts } = require('../procurement/live-restock-request');
const { restockMeta } = require('../inventory-restock-queue');
const { convertInventoryQuantity } = require('../inventory-units');
const inventoryOperations = require('../inventory-operations');
const { REQUEST_HELD, LOCK_NOT_AVAILABLE } = require('./siteone-request-close');
const { etDateString } = require('../../utils/datetime-et');

// A 1.25 oz bottle is 35.4369 g: the same bottles added up from ounces and from grams differ in the last decimals.
const ROUNDING_SLACK = 0.001;
const round4 = (value) => Math.round(value * 10000) / 10000;
const requests = (conn) => conn('product_restock_requests');
const liveForProduct = (conn, productId) => exceptDrafts(requests(conn).where({ product_id: productId }).whereIn('status', LIVE_RESTOCK_STATUSES)).select('id');

/**
 * What the invoices brought for this request, in its own unit: { quantity, unit, on, enough, covered }. `enough`: all
 * of it reaches the asked amount; `covered`: the part that counts (see the header) does, so the line is done. null
 * when nothing came in, or a person has to decide.
 */
async function stockInSinceAsked(conn, request, product) {
  const asked = Number(request.requested_quantity);
  const unit = request.unit || product.inventory_unit;
  if ((await liveForProduct(conn, request.product_id)).length !== 1) return null;
  if (await conn('vendor_orders').where({ restock_request_id: request.id }).first('id')) return null;
  const askedOn = etDateString(new Date(request.created_at));
  const lastDone = await requests(conn).where({ product_id: request.product_id, status: 'received' }).max('closed_at as at').first();
  const usedUpTo = new Date(lastDone.at || 0);
  const invoices = (await inventoryOperations.receiptStockAddedSince(conn, request))
    .filter((row) => row.purchased_on && row.purchased_on >= askedOn && row.created_at > usedUpTo)
    .map((row) => ({ on: row.purchased_on, quantity: convertInventoryQuantity(Number(row.quantity), row.unit, unit) }));
  // An amount that cannot be compared with the ask is a person's call.
  if (!(asked > 0) || !invoices.length || !invoices.every((invoice) => invoice.quantity > 0)) return null;
  const total = (rows) => round4(rows.reduce((sum, invoice) => sum + invoice.quantity, 0));
  const reaches = (quantity) => quantity >= asked * (1 - ROUNDING_SLACK);
  const counted = invoices.filter((invoice) => request.status === 'ordered' || invoice.on > askedOn);
  return {
    quantity: total(invoices), unit, on: invoices.at(-1).on, enough: reaches(total(invoices)), covered: reaches(total(counted)),
  };
}

// The caller holds the product row, and a manual action takes request -> product, so waiting here could deadlock.
// NOWAIT: a held request rolls the invoice line back, its stock too, and the next sweep retries it.
async function lockRequest(trx, requestId) {
  try {
    return await requests(trx).where({ id: requestId }).forUpdate().noWait().first();
  } catch (err) {
    if (err?.code !== LOCK_NOT_AVAILABLE) throw err;
    throw Object.assign(new Error(`restock request ${requestId} is held by another action; this invoice line retries on the next sweep`), { code: REQUEST_HELD });
  }
}

/**
 * Take the product's line off the order list when the invoice line just logged completes it, else note what came in.
 * Call in the invoice line's transaction, after its movement, with the product row locked. true = handled here;
 * false = there is no line, or a person has to look at it.
 */
async function settleOrderListLine(trx, { productId, product, email, orderNumber, movementId }) {
  const [live] = await liveForProduct(trx, productId);
  const request = live && await lockRequest(trx, live.id);
  if (!request || !LIVE_RESTOCK_STATUSES.includes(request.status)) return false;
  const found = await stockInSinceAsked(trx, request, product);
  if (!found) return false;
  const { covered, ...cameIn } = found;
  const receipt = { ...cameIn, emailId: email.id, orderNumber: orderNumber || null, movementId };
  await requests(trx).where({ id: request.id }).update({
    updated_at: new Date(),
    metadata: { ...restockMeta(request.metadata), [covered ? 'closedByReceipt' : 'cameIn']: receipt },
    ...(covered ? { status: 'received', closed_at: new Date(), closed_by: null } : {}),
  });
  if (covered) await inventoryOperations.closeTechRestockAskBell(trx, request.id, 'Bought: a supplier invoice added the stock');
  return true;
}

module.exports = { stockInSinceAsked, settleOrderListLine };
