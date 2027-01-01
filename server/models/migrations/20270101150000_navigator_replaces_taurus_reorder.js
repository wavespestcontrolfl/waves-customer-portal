/**
 * Navigator SC is bought from now on, not Taurus SC (owner 2027-01-01,
 * docs/design/decisions/2027-01-01-navigator-at-full-strength-twice-a-year.md).
 *
 * Taurus SC stops reordering itself; what is left stays in stock and is used up, and an open request to
 * buy more is withdrawn. Navigator SC takes over its automatic reorder: the
 * same store, and one 78 fl oz jug when 82 fl oz or less is left. It was never counted, and a blank count never reorders, so it
 * starts at 0. A count already on file stays. Nothing is ordered here: it shows as low stock, and a reorder request is raised only
 * while GATE_AUTO_REORDER is on, as for any other product. No customer price reads any of this.
 *
 * Changes nothing unless there is exactly one active row of each, kept in fluid ounces, and Taurus still reorders itself.
 * down() is a documented no-op: the office can edit every one of these. The audit row holds the values from before.
 */
const MIGRATION = '20270101150000_navigator_replaces_taurus_reorder';
const [TAURUS, NAVIGATOR] = ['Taurus SC', 'Navigator SC'];
const SETTINGS = { low_stock_threshold: 82, reorder_quantity: 78 };
const FIELDS = ['id', 'name', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold', 'reorder_quantity', 'auto_reorder_enabled', 'auto_reorder_vendor_id'];

// An open request keeps asking the office to buy Taurus after the switch is off. One the store already has stays as it is.
async function withdrawTaurusRequest(knex, taurus) {
  const orders = require('../../services/procurement/order-dispatch');
  if (await orders.findLiveAutoOrder(knex, taurus.id)) return;
  const open = await knex('product_restock_requests').where({ product_id: taurus.id, source: 'auto_reorder', status: 'open' }).forUpdate().select('id', 'metadata');
  for (const request of open) await orders.cancelAtClaim(knex, { request, product: taurus, m: request.metadata || {}, ineligible: 'auto_reorder_disabled' });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'auto_reorder_enabled'))) return;
  const rows = await knex('products_catalog').whereIn('name', [TAURUS, NAVIGATOR]).where({ active: true }).orderBy('id').forUpdate().select(FIELDS);
  const [taurus, navigator] = [TAURUS, NAVIGATOR].map((name) => rows.find((row) => row.name === name));
  const inFlOz = navigator && ['fl_oz', null].includes(navigator.inventory_unit);
  if (rows.length !== 2 || !taurus || !inFlOz || !taurus.auto_reorder_enabled) {
    console.log(`[${MIGRATION}] kept as it is: ${rows.length} active rows, Navigator in ${navigator?.inventory_unit}, Taurus reorder ${taurus?.auto_reorder_enabled}`);
    return;
  }
  await knex('products_catalog').where({ id: taurus.id }).update({ auto_reorder_enabled: false, updated_at: knex.fn.now() });
  await withdrawTaurusRequest(knex, taurus);
  await knex('products_catalog').where({ id: navigator.id }).update({
    ...SETTINGS,
    auto_reorder_enabled: true,
    auto_reorder_vendor_id: navigator.auto_reorder_vendor_id || taurus.auto_reorder_vendor_id,
    inventory_on_hand: navigator.inventory_on_hand ?? 0,
    inventory_unit: 'fl_oz',
    updated_at: knex.fn.now(),
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'products_catalog', resource_id: String(navigator.id),
    metadata: { before: rows, after: await knex('products_catalog').whereIn('id', [taurus.id, navigator.id]).orderBy('id').select(FIELDS) }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] automatic reorder moved from ${TAURUS} to ${NAVIGATOR}`);
};

exports.down = async function down() {};
