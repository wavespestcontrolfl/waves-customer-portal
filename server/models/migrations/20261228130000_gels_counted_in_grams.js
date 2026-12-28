/**
 * Gel baits are counted in grams, the unit visits record them in, so each use comes off stock (as the owner's ant gel already is,
 * 20261224121000). Stocked by the tube, "5 g" could not be taken from "each" and nothing moved.
 *
 * Only a gel nobody has counted changes: no count, no low-stock level and no reorder amount, so no number is ever read in the wrong
 * unit. A gel with one of those is logged and left for the office, because the catalog does not say whether it counts tubes or boxes.
 * down() is a no-op: a gel may have been counted in grams by then, and the audit rows hold the unit from before.
 */
const MIGRATION = '20261228130000_gels_counted_in_grams';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const gels = await knex('products_catalog').where({ active: true })
    .whereIn('category', ['bait', 'insecticide'])
    .whereRaw("concat_ws(' ', name, formulation) ~* ?", ['\\mgels?\\M'])
    .whereRaw("lower(inventory_unit) IN ('each', 'tube', 'tubes', 'box', 'boxes')")
    .orderBy('name').forUpdate().select('id', 'name', 'inventory_unit', 'inventory_on_hand', 'low_stock_threshold', 'reorder_quantity');
  for (const gel of gels) {
    if ([gel.inventory_on_hand, gel.low_stock_threshold, gel.reorder_quantity].some((value) => value != null)) {
      console.warn(`[${MIGRATION}] ${gel.name}: already counted by the ${gel.inventory_unit}, left for the office`);
      continue;
    }
    await knex('products_catalog').where({ id: gel.id }).update({ inventory_unit: 'g', updated_at: knex.fn.now() });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'products_catalog', resource_id: String(gel.id),
      metadata: { migration: MIGRATION, product: gel.name, unitBefore: gel.inventory_unit, unitAfter: 'g' }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
