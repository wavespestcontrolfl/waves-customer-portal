/**
 * A price finding may now say "buy Navigator SC" (approved for Taurus SC by the owner 2026-11-26). Both conditions of
 * 20261224090000_approved_generics_buy_ok.js are met since 20261224110000_navigator_sc.js: Navigator is its own catalog
 * product, and the yearly count adds Taurus, Navigator and Termidor SC together.
 */
const PAIR = { product_name: 'Taurus SC', generic_name: 'Navigator SC' };

exports.up = async function up(knex) {
  await knex('approved_product_generics').where({ ...PAIR, active: true }).update({ buy_ok: true });
};

exports.down = async function down(knex) {
  await knex('approved_product_generics').where(PAIR).update({ buy_ok: false });
};
