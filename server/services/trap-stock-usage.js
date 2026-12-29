/**
 * trap-stock-usage.js: the snap traps a visit puts out come off stock, and the ones it brings back go on.
 *
 * Every rodent trapping close-out records how many traps were set ("Initial setup" with a trap count) but no product line,
 * so stock never moved. The completion asks this module for that use and hands it to its own deductProductInventory, the one
 * writer of a visit's stock: the count guard, the movement, the cost and the below-zero alert are the same as for a product line.
 *
 * A setup takes off the traps it set. A check finds the same traps again, so it moves only what the technician enters
 * (`trapsUsed`, owner 2026-12-24): above zero came off the truck, below zero went back in inventory. Traps a visit takes out
 * and does not enter are not put back (some are thrown away). A visit whose technician logged a trap as a product is left to
 * that line for what it used.
 */
// On the stock movement of traps put back, so a receipt never takes it for the box it is logging.
const TRAPS_RETURNED_SOURCE = 'visit_traps_returned';
const TRAP_PRODUCT = 'Victor Expanded Trigger Rat Snap Trap';
const TRAP_CATEGORY = 'rodent_trap';
const MOST_TRAPS = 99;
const wholeCount = (value) => (Number.isInteger(value) && Math.abs(value) <= MOST_TRAPS ? value : 0);

/**
 * The traps this visit took from stock, below zero when it put some back. `sections` are the visit's typed findings (its own
 * and any companion's), each { type, values }.
 */
function trapsTaken(sections, trapsUsed) {
  const values = sections.find((section) => section?.type === 'rodent_trapping')?.values;
  if (!values) return 0;
  if (String(values.trap_visit_type || '').trim() !== 'Initial setup') return wholeCount(trapsUsed);
  const count = Number(values.traps_checked);
  return Number.isInteger(count) && count > 0 ? count : 0;
}

/** Puts traps back on the shelf. Stock never counted stays uncounted, and a count made after the visit already has them. */
async function putBack(trx, { product, quantity, serviceRecord, scheduledService }) {
  const { inventory_on_hand: onHand } = await trx('products_catalog').where({ id: product.id }).forUpdate().first('inventory_on_hand');
  if (onHand == null || await require('./inventory-count-guard').stockHoldFor(trx, product.id, { scheduledService, serviceRecord })) return;
  const { movement } = await require('./inventory-operations').adjustStock(product.id, {
    movementType: 'correction', quantity, unit: 'each', reason: 'Traps put back after a visit',
  }, { trx, source: TRAPS_RETURNED_SOURCE, technicianId: scheduledService.technician_id });
  await trx('product_inventory_movements').where({ id: movement.id })
    .update({ service_record_id: serviceRecord.id, scheduled_service_id: scheduledService.id, customer_id: scheduledService.customer_id });
}

const trapProduct = (conn) => conn('products_catalog').where({ name: TRAP_PRODUCT, active: true }).first();

/** The full form's line for the traps a check used or put back; none when Inventory has no such trap. */
async function trapLine(conn) {
  const product = await trapProduct(conn);
  return product ? [{ label: 'Victor traps', traps: true, step: 1, productIds: [product.id] }] : [];
}

/**
 * Moves a finished visit's traps in the completion's transaction and returns the deductions made: one, or none.
 * `deduct` is deductProductInventory; `loggedProducts` are the catalog rows of the visit's product lines.
 */
async function moveVisitTraps(trx, { isIncompleteVisit, visitPerformed, sections, trapsUsed, loggedProducts, deduct, serviceRecord, scheduledService }) {
  const count = isIncompleteVisit || !visitPerformed ? 0 : trapsTaken(sections, trapsUsed);
  if (!count || (count > 0 && loggedProducts.some((product) => product.category === TRAP_CATEGORY))) return [];
  const product = await trapProduct(trx);
  if (!product) return [];
  if (count < 0) {
    await putBack(trx, { product, quantity: -count, serviceRecord, scheduledService });
    return [];
  }
  return [await deduct(trx, {
    product, productInput: { totalAmount: count, amountUnit: 'each' }, serviceProduct: { id: null }, serviceRecord, scheduledService,
  })];
}

module.exports = { moveVisitTraps, trapLine, TRAPS_RETURNED_SOURCE };
