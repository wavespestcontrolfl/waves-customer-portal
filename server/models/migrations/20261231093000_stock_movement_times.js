/**
 * A stock movement is stamped when it is written, not when its transaction began (owner 2026-12-30, stock per truck).
 * Every writer holds the product's lock by then, so the times sort in the order the stock changed. A transaction that
 * began before a truck was counted and wrote after it used to be stamped before the count, and went missing from the truck.
 */
exports.up = (knex) => knex.raw('ALTER TABLE product_inventory_movements ALTER COLUMN created_at SET DEFAULT clock_timestamp()');

exports.down = (knex) => knex.raw('ALTER TABLE product_inventory_movements ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP');
