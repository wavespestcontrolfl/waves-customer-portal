/**
 * Armada 50 WDG goes down at 1.35 oz per 1,000 sq ft, 76.5 g in 4 gal (owner 2026-12-26: his medium large patch rate, for the October
 * step on St. Augustine and Bermuda and the November step on Bermuda). On file it was 0.3 oz, half of the label's lowest rate
 * (EPA 101563-142, 2025-07-24: 0.6 to 1.5 oz; large patch 1.2 to 1.5 oz, 28 days apart; 145 oz an acre, 3.3 oz per 1,000 sq ft, a year).
 *
 *  1. lawn_protocol_products: the Bermuda October and November rows. The February row (only after spring dead spot in January) stays:
 *     with both fall sprays, a third at this rate would pass the label's year.
 *  2. products_catalog: the everyday rate, which St. Augustine's October step uses, and the label's lowest rate (0.2 on file).
 *  3. product_limits: the label's yearly amount, as a warning.
 * Each value moves only while it still holds the old one. The rows' FRAC group, 7 on file, becomes the label's 3+11. Recorded
 * applications and customer prices are not touched.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive).
 */
const NAME = 'Armada 50 WDG';
const WINDOWS = ['oct_final_n_sds_prevent', 'nov_sds_prevent_2_k'];
const OLD = { rate: 0.3, min: 0.2 };
const NEW = { rate: 1.35, min: 0.6, year: 3.3 };

exports.up = async function up(knex) {
  const [product, ...others] = await knex('products_catalog').where({ name: NAME }).select('id');
  if (!product || others.length) return;
  const now = knex.fn.now();
  await knex('lawn_protocol_products').where({ product_name: NAME, rate_per_1000: OLD.rate, rate_unit: 'oz' })
    .whereIn('lawn_protocol_window_id', knex('lawn_protocol_windows').whereIn('window_key', WINDOWS).select('id'))
    .update({ rate_per_1000: NEW.rate, updated_at: now });
  await knex('lawn_protocol_products').where({ product_name: NAME }).whereRaw("gates->>'frac' = '7'")
    .update({ gates: knex.raw("jsonb_set(gates::jsonb, '{frac}', '\"3+11\"')"), updated_at: now });
  await knex('products_catalog').where({ id: product.id, default_rate_per_1000: OLD.rate, rate_unit: 'oz' }).update({ default_rate_per_1000: NEW.rate, updated_at: now });
  await knex('products_catalog').where({ id: product.id, min_label_rate_per_1000: OLD.min, rate_unit: 'oz' }).update({ min_label_rate_per_1000: NEW.min, updated_at: now });
  const limit = { product_id: product.id, match_type: 'product', limit_type: 'annual_max_rate' };
  if (await knex('product_limits').where(limit).first('id')) return;
  await knex('product_limits').insert({ ...limit, limit_value: NEW.year, limit_unit: 'oz/1000sf/year', severity: 'warning',
    description: 'Armada 50 WDG: at most 3.3 oz per 1,000 sq ft a year (label, EPA 101563-142: 145 oz an acre).' });
};

// Documented no-op: see the header.
exports.down = async function down() {};

Object.assign(exports, { NAME, WINDOWS, OLD, NEW });
