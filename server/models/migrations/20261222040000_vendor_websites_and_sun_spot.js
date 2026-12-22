/**
 * Owner 2026-12-22: remove Sun Spot Supply, and fix the three vendors whose website on file does not open.
 *   BWI Companies: bfrg.com is a domain for sale; the company is at bwicompanies.com.
 *   Golf Course Lawn Store: the store is at golfcourselawn.store, the host the price scan already knows.
 *   Geoponics: geoponics.com has no valid certificate; the company is at geoponicscorp.com.
 *
 * A website changes only while it still holds the seeded value. Sun Spot Supply is deleted only while no price or order row
 * names it, because those rows would be deleted or lose their vendor with it; otherwise it is turned off and logged.
 *
 * down() is a documented no-op: vendor rows are admin-editable. The audit_log events hold every value from before.
 */
const TAG = 'migration:20261222040000';
const LOG = '[20261222040000]';
const WEBSITES = [
  ['BWI Companies', 'https://www.bfrg.com', 'https://www.bwicompanies.com'],
  ['Golf Course Lawn Store', 'https://www.golfcourselawnstore.com', 'https://golfcourselawn.store'],
  ['Geoponics', 'https://www.geoponics.com', 'https://geoponicscorp.com'],
];
const RETIRED = 'Sun Spot Supply';
const HISTORY = [
  ['vendor_pricing', 'vendor_id'], ['price_approvals', 'vendor_id'], ['price_approval_events', 'vendor_id'],
  ['price_history', 'vendor_id'], ['price_snapshots', 'vendor_id'], ['distributor_product_map', 'vendor_id'],
  ['price_refresh_requests', 'vendor_id'], ['price_scrape_jobs', 'vendor_id'], ['price_auto_approve_rules', 'vendor_id'],
  ['product_aliases', 'vendor_id'], ['vendor_orders', 'vendor_id'], ['vendor_order_emails', 'vendor_id'],
  ['products_catalog', 'auto_reorder_vendor_id'], ['products_catalog', 'best_price_vendor_id_cached'],
];

const audit = (knex, action, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: 'vendor', resource_id: String(id), metadata, critical: true, trx: knex,
});

async function fixWebsites(knex) {
  for (const [name, from, to] of WEBSITES) {
    const [row] = await knex('vendors').where({ name, website: from }).update({ website: to, updated_at: knex.fn.now() }).returning('id');
    if (row) await audit(knex, 'website', row.id, { name, before: from, after: to });
    else console.log(`${LOG} ${name}: website is not ${from}, kept`);
  }
}

async function tablesNaming(knex, vendorId) {
  const found = [];
  for (const [table, column] of HISTORY) {
    if (await knex.schema.hasColumn(table, column) && await knex(table).where(column, vendorId).first(column)) found.push(`${table}.${column}`);
  }
  return found;
}

async function removeSunSpot(knex) {
  const vendor = await knex('vendors').where({ name: RETIRED }).forUpdate().first();
  if (!vendor) return;
  const namedBy = await tablesNaming(knex, vendor.id);
  if (namedBy.length) {
    await knex('vendors').where({ id: vendor.id }).update({ active: false, price_scraping_enabled: false, updated_at: knex.fn.now() });
    console.log(`${LOG} ${RETIRED} turned off, not deleted: ${namedBy.join(', ')}`);
  } else {
    await knex('vendors').where({ id: vendor.id }).del();
  }
  await audit(knex, namedBy.length ? 'vendor_off' : 'vendor_removed', vendor.id, {
    name: vendor.name, code: vendor.code, type: vendor.type, notes: vendor.notes, active: vendor.active, named_by: namedBy,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('vendors'))) return;
  await fixWebsites(knex);
  await removeSunSpot(knex);
};

// Documented no-op: see the header.
exports.down = async function down() {};
