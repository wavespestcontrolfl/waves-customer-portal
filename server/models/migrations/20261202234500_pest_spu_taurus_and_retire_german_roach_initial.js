/**
 * 2026-12-02 General Pest & Cockroach Audit ($0 cleanups):
 *  1. Update Quarterly Pest Control Taurus SC SPU from 4.0 -> 1.6 fl oz (0.03% label rate per 4 gal),
 *     keeping LESCO 90/10 Nonionic Surfactant (0.25 fl oz) intact per 2026-11-19 ruling.
 *  2. Set services.customer_visible = false on retired german_roach_initial.
 */

const OLD_RECIPE_NOTE = 'Regular quarterly pest COGS recipe (2026-11-28 audit): Taurus SC 4 fl oz + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
const NEW_RECIPE_NOTE = 'Regular quarterly pest COGS recipe (2026-12-02 audit): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('service_product_usage') && await knex.schema.hasTable('products_catalog')) {
    const taurusRows = await knex('products_catalog')
      .whereRaw("LOWER(TRIM(name)) = 'taurus sc'")
      .select('id');
    const taurusIds = taurusRows.map((r) => r.id);
    if (taurusIds.length > 0) {
      await knex('service_product_usage')
        .where({ service_type: 'Quarterly Pest Control', usage_unit: 'fl_oz' })
        .whereIn('product_id', taurusIds)
        .update({ usage_amount: 1.6, notes: NEW_RECIPE_NOTE });
    }
    await knex('service_product_usage')
      .where({ service_type: 'Quarterly Pest Control', notes: OLD_RECIPE_NOTE })
      .update({ notes: NEW_RECIPE_NOTE });
  }

  if (await knex.schema.hasTable('services')) {
    await knex('services')
      .where({ service_key: 'german_roach_initial' })
      .update({ customer_visible: false });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('service_product_usage') && await knex.schema.hasTable('products_catalog')) {
    const taurusRows = await knex('products_catalog')
      .whereRaw("LOWER(TRIM(name)) = 'taurus sc'")
      .select('id');
    const taurusIds = taurusRows.map((r) => r.id);
    if (taurusIds.length > 0) {
      await knex('service_product_usage')
        .where({ service_type: 'Quarterly Pest Control', usage_unit: 'fl_oz', usage_amount: 1.6 })
        .whereIn('product_id', taurusIds)
        .update({ usage_amount: 4.0, notes: OLD_RECIPE_NOTE });
    }
    await knex('service_product_usage')
      .where({ service_type: 'Quarterly Pest Control', notes: NEW_RECIPE_NOTE })
      .update({ notes: OLD_RECIPE_NOTE });
  }

  if (await knex.schema.hasTable('services')) {
    await knex('services')
      .where({ service_key: 'german_roach_initial' })
      .update({ customer_visible: true });
  }
};
