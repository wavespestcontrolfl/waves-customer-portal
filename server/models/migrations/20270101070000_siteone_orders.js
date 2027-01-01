/**
 * Migration — our SiteOne orders as the SiteOne account itself lists them (owner 2027-01-01).
 *
 * The office Mac reads them, look only (services/procurement/siteone-order-pages.js). `status` is SiteOne's own word. `items` and
 * `po_number` come from the order's own page, and stay null until it was opened. `canceled_at`: when it was first read as canceled;
 * `cancel_handled_at`: its products went back in the cart and the office was told, or it was canceled before we ever looked.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('siteone_orders')) return;
  await knex.schema.createTable('siteone_orders', (t) => {
    t.string('order_number', 20).primary(); // as SiteOne names it, M174000000
    t.date('placed_on').notNullable();
    t.string('status', 40).notNullable();
    t.integer('total_cents').notNullable();
    t.string('branch_store_id', 10);
    t.date('pickup_on');
    t.string('po_number', 60);
    t.jsonb('items'); // [{ sku, title, quantity }]
    t.timestamp('canceled_at', { useTz: true });
    t.timestamp('cancel_handled_at', { useTz: true });
    t.timestamp('first_read_at', { useTz: true }).notNullable();
    t.timestamp('read_at', { useTz: true }).notNullable();
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('siteone_orders');
};
