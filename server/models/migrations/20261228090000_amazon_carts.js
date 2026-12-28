/**
 * Amazon Business Punchout (owner 2026-12-27): the carts staff fill on Amazon and send back to the portal.
 *
 * 1. amazon_carts: one row per shopping session. started (sent to Amazon) -> returned (the cart came back, nothing bought)
 *    -> sent (Buy was tapped once) or removed. Only a hash of the return address's token is kept.
 * 2. vendor_orders: an Amazon order is one ledger row for the whole cart, so the spending limits count it like any other.
 *    It has no restock request, because a cart may hold things that are not in Inventory. Every row belongs to exactly one:
 *    a restock request or an Amazon cart, and each of those has at most one row, ever.
 */
const OWNER = 'vendor_orders_one_owner_check';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('amazon_carts'))) {
    await knex.schema.createTable('amazon_carts', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('status', 12).notNullable().defaultTo('started');
      t.boolean('test_mode').notNullable();
      t.uuid('started_by').references('id').inTable('technicians').onDelete('SET NULL');
      t.uuid('buyer_cookie').notNullable().unique();
      t.string('return_token_hash', 64).notNullable().unique();
      t.timestamp('return_expires_at', { useTz: true }).notNullable();
      t.timestamp('returned_at', { useTz: true });
      t.jsonb('lines').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
      t.integer('item_cents');
      t.integer('shipping_cents'); // null: Amazon did not say
      t.integer('tax_cents');
      t.integer('total_cents');
      t.timestamps(true, true);
      t.index(['status', 'created_at']);
    });
    await knex.raw("ALTER TABLE amazon_carts ADD CONSTRAINT amazon_carts_status_check CHECK (status IN ('started', 'returned', 'sent', 'removed'))");
  }
  if (!(await knex.schema.hasColumn('vendor_orders', 'amazon_cart_id'))) {
    await knex.schema.alterTable('vendor_orders', (t) => {
      t.uuid('amazon_cart_id').unique().references('id').inTable('amazon_carts').onDelete('RESTRICT');
    });
    await knex.raw('ALTER TABLE vendor_orders ALTER COLUMN restock_request_id DROP NOT NULL');
    await knex.raw(`ALTER TABLE vendor_orders ADD CONSTRAINT ${OWNER} CHECK (num_nonnulls(restock_request_id, amazon_cart_id) = 1)`);
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('vendor_orders', 'amazon_cart_id')) {
    const [{ count }] = await knex('vendor_orders').whereNotNull('amazon_cart_id').count({ count: '*' });
    if (Number(count) > 0) throw new Error(`vendor_orders holds ${count} Amazon order(s): rollback refused, archive them first`);
    await knex.raw(`ALTER TABLE vendor_orders DROP CONSTRAINT IF EXISTS ${OWNER}`);
    await knex.raw('ALTER TABLE vendor_orders ALTER COLUMN restock_request_id SET NOT NULL');
    await knex.schema.alterTable('vendor_orders', (t) => { t.dropColumn('amazon_cart_id'); });
  }
  await knex.schema.dropTableIfExists('amazon_carts');
};
