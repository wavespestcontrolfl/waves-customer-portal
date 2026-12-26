/**
 * Armada 50 WDG's everyday rate is 1.35 oz per 1,000 sq ft (owner 2026-12-26: his medium large patch rate, everywhere). 20261226190100
 * moved it only from the seeded 0.3, and production has held 0.6, the label's lowest, since the label check of 2026-10-26. It is where
 * Armada added by hand on the finish sheet starts. Any other value is left as it is and named in the log.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive).
 */
const { NAME, NEW } = require('./20261226190100_armada_large_patch_rate');

const FROM = 0.6;

exports.up = async function up(knex) {
  const [product, ...others] = await knex('products_catalog').where({ name: NAME }).select('id', 'default_rate_per_1000', 'rate_unit');
  if (!product || others.length) return;
  const held = Number(product.default_rate_per_1000);
  if (held === NEW.rate && product.rate_unit === 'oz') return;
  const moved = await knex('products_catalog').where({ id: product.id, default_rate_per_1000: FROM, rate_unit: 'oz' })
    .update({ default_rate_per_1000: NEW.rate, updated_at: knex.fn.now() });
  if (!moved) console.warn(`[armada_everyday_rate] left at ${product.default_rate_per_1000} ${product.rate_unit}, not ${NEW.rate} oz`);
};

// Documented no-op: see the header.
exports.down = async function down() {};
