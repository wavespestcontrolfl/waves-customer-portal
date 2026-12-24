/**
 * trap-stock-usage.js: the snap traps a setup visit puts out come off stock.
 *
 * Every rodent trapping close-out records how many traps were set ("Initial setup" with a trap count) but no product line,
 * so stock never moved. The completion asks this module for that use and hands it to its own deductProductInventory, the one
 * writer of a visit's stock: the count guard, the movement, the cost and the below-zero alert are the same as for a product line.
 *
 * Only a setup counts. A check finds the same traps again, and traps taken out are not put back (some are thrown away): staff
 * add the ones they keep on the Inventory page. A visit whose technician logged a trap as a product is left to that line.
 */
const TRAP_PRODUCT = 'Victor Expanded Trigger Rat Snap Trap';
const TRAP_CATEGORY = 'rodent_trap';

/** The traps set today: `sections` are the visit's typed findings (its own and any companion's), each { type, values }. */
function trapsSet(sections) {
  const values = sections.find((section) => section?.type === 'rodent_trapping')?.values;
  if (String(values?.trap_visit_type || '').trim() !== 'Initial setup') return 0;
  const count = Number(values.traps_checked);
  return Number.isInteger(count) && count > 0 ? count : 0;
}

/**
 * Takes a finished setup's traps off stock in the completion's transaction and returns the deductions made: one, or none.
 * `deduct` is deductProductInventory; `loggedProducts` are the catalog rows of the visit's product lines.
 */
async function takeSetupTraps(trx, { isIncompleteVisit, visitPerformed, sections, loggedProducts, deduct, serviceRecord, scheduledService }) {
  const count = isIncompleteVisit || !visitPerformed ? 0 : trapsSet(sections);
  if (!count || loggedProducts.some((product) => product.category === TRAP_CATEGORY)) return [];
  const product = await trx('products_catalog').where({ name: TRAP_PRODUCT, active: true }).first();
  if (!product) return [];
  return [await deduct(trx, {
    product, productInput: { totalAmount: count, amountUnit: 'each' }, serviceProduct: { id: null }, serviceRecord, scheduledService,
  })];
}

module.exports = { takeSetupTraps };
