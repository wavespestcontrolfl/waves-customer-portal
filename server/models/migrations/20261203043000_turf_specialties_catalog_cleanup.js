// Zero-price catalog & hygiene cleanup for Turf Specialties & Area Add-Ons (owner 2026-12-02):
// 1. Hide Top Dressing from public quote selection and clear stale catalog range figures (quote-only per 10-29).
// 2. Replace stale $2,443 Plugging catalog base_price placeholder with the $250 floor.
// 3. Reclassify standalone Fire Ant service row as L&O / lawn_care (Topchoice turf broadcast).
// 4. Deactivate unstocked Arena 0.25G so field closeout logs only Arena 50 WDG.
// 5. Mark discontinued Roundup QuikPro SC SKU 89149037-NLA as needs_pricing / discontinued.
//
// down() is a documented no-op because catalog rows are admin-editable.

const MIGRATION = '20261203043000_turf_specialties_catalog_cleanup';
const LOG = '[20261203043000]';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('services')) {
    await knex('services')
      .where({ service_key: 'top_dressing' })
      .update({
        public_quote_selectable: false,
        base_price: null,
        price_range_min: null,
        price_range_max: null,
        updated_at: knex.fn.now(),
      });

    await knex('services')
      .where({ service_key: 'plugging' })
      .andWhere('base_price', 2443)
      .update({
        base_price: 250.00,
        price_range_min: 250.00,
        updated_at: knex.fn.now(),
      });

    await knex('services')
      .where({ service_key: 'fire_ant' })
      .update({
        tax_service_key: 'lawn_care',
        license_category: 'L&O',
        updated_at: knex.fn.now(),
      });
  }

  if (await knex.schema.hasTable('products_catalog')) {
    await knex('products_catalog')
      .where({ name: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide', active: true })
      .update({
        active: false,
        updated_at: knex.fn.now(),
      });

    await knex('products_catalog')
      .where({ name: 'Roundup QuikPro SC' })
      .update({
        needs_pricing: true,
        updated_at: knex.fn.now(),
      });
  }

  if (await knex.schema.hasTable('vendor_pricing')) {
    await knex('vendor_pricing')
      .where({ vendor_sku: '89149037-NLA' })
      .update({
        availability: 'discontinued',
        availability_status: 'out_of_stock',
        updated_at: knex.fn.now(),
      });
  }

  console.log(`${LOG} turf specialties catalog cleanup complete`);
};

// Documented no-op: services, products_catalog, and vendor_pricing rows are admin-editable.
exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
