// Follow-up to 20261203043000_turf_specialties_catalog_cleanup (frozen after push):
// eligibleVendorPricing checks vendor_pricing.is_active (not availability/availability_status),
// so a discontinued quote for Roundup QuikPro SC (SKU 89149037-NLA) must also be marked
// is_active = false and its product's cached best_price recalculated from remaining eligible rows.
//
// down() is a documented no-op because vendor_pricing and products_catalog are admin-editable.

const MIGRATION = '20261203044500_deactivate_discontinued_quikpro_vendor_quote';
const LOG = '[20261203044500]';
const DISCONTINUED_SKU = '89149037-NLA';

exports.up = async function up(knex, deps = {}) {
  if (!(await knex.schema.hasTable('vendor_pricing'))) return;

  const rows = await knex('vendor_pricing')
    .where({ vendor_sku: DISCONTINUED_SKU })
    .select('id', 'product_id');

  if (!rows.length) {
    console.log(`${LOG} no vendor_pricing rows found for ${DISCONTINUED_SKU}`);
    return;
  }

  await knex('vendor_pricing')
    .where({ vendor_sku: DISCONTINUED_SKU })
    .update({
      is_active: false,
      is_best_price: false,
      availability: 'discontinued',
      availability_status: 'out_of_stock',
      updated_at: knex.fn.now(),
    });

  const productIds = Array.from(new Set(rows.map((r) => r.product_id).filter(Boolean)));
  if (productIds.length && (await knex.schema.hasTable('products_catalog')) && (await knex.schema.hasTable('vendors'))) {
    const recalcBestPrice = deps.recalcBestPrice || require('../../routes/admin-inventory').recalcBestPrice;
    for (const productId of productIds) {
      await recalcBestPrice(productId, knex);
    }
  }

  console.log(`${LOG} deactivated ${rows.length} discontinued vendor quote(s) for ${DISCONTINUED_SKU} and recalculated ${productIds.length} product(s)`);
};

// Documented no-op: vendor_pricing and products_catalog rows are admin-editable.
exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
