/**
 * The hidden products of 20261227190000 carry no rates, but were stamped as if their label rates were checked. That stamp quiets the
 * first-stock warning and reads as "rate verified" on the job card, so it comes off. The label link and the Florida note stay. A row
 * the office has verified since carries another name and is left alone. down() is a no-op.
 */
const STAMPED_BY = 'label-check-2026-12-27';

exports.up = async function up(knex) {
  const names = require('./20261227190000_diagnose_products_hidden').PRODUCTS.map(({ name }) => name);
  await knex('products_catalog').whereIn('name', names).where({ label_verified_by: STAMPED_BY }).update({ label_verified_at: null, label_verified_by: null });
};

exports.down = async function down() {};
