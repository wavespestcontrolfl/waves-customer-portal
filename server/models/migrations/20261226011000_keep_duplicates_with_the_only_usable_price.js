/**
 * Follow-up to 20261226010000, which is pushed and cannot change. It let a pair merge when the kept product had any active
 * price from the duplicate's vendor, even an expired or rejected one. A duplicate that holds the only usable price from a
 * vendor (the shared rule in vendor-pricing-eligibility) goes back in the Inventory list, so the price is not out of sight.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');

const MIGRATION = '20261226011000_keep_duplicates_with_the_only_usable_price';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  const usable = (productId) => eligibleVendorPricing(knex('vendor_pricing').where({ product_id: productId }));
  const merged = await knex('products_catalog').whereNotNull('merged_into_id').orderBy('name').forUpdate();
  for (const duplicate of merged) {
    const onlyHere = await usable(duplicate.id)
      .whereNotIn('vendor_id', usable(duplicate.merged_into_id).select('vendor_id')).first('id');
    if (!onlyHere) continue;
    await knex('products_catalog').where({ id: duplicate.id }).update({ merged_into_id: null, updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:left`, resource_type: 'products_catalog', resource_id: String(duplicate.id),
      metadata: { duplicate: duplicate.name, keptId: duplicate.merged_into_id, problems: ['the only usable price from a vendor'] },
      critical: true, trx: knex,
    });
    console.info(`[${MIGRATION}] ${duplicate.name}: left in the list (the only usable price from a vendor)`);
  }
};

// Merging those rows again would hide the price; 20261226010000's down() drops the column.
exports.down = async function down() {};
