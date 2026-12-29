/** get_price_trends on the real tables: price_approvals and vendors both have created_at, which a mocked query cannot show. */
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');

(SKIP ? describe.skip : describe)('get_price_trends (real PG)', () => {
  let db;
  let executeProcurementTool;
  const tag = randomUUID().slice(0, 8);
  const product = { id: randomUUID(), name: `Trend product ${tag}` };
  const vendor = { id: randomUUID(), name: `Trend vendor ${tag}` };
  const daysAgo = (days) => new Date(Date.now() - days * 86400000);

  beforeAll(async () => {
    db = require('../models/db');
    ({ executeProcurementTool } = require('../services/intelligence-bar/procurement-tools'));
    await db('products_catalog').insert(product);
    await db('vendors').insert(vendor);
    await db('vendor_pricing').insert({ product_id: product.id, vendor_id: vendor.id, price: 54, previous_price: 50 });
    const approval = { product_id: product.id, vendor_id: vendor.id, old_price: 50, price_change_pct: 8, status: 'approved' };
    await db('price_approvals').insert([
      { ...approval, new_price: 54, created_at: daysAgo(10) },
      { ...approval, new_price: 52, created_at: daysAgo(40) },
      { ...approval, new_price: 40, created_at: daysAgo(200) },
      { ...approval, new_price: 99, created_at: daysAgo(5), status: 'pending' },
    ]);
  });

  // The approvals and prices go with the product (ON DELETE CASCADE).
  afterAll(async () => {
    await db('products_catalog').where({ id: product.id }).del();
    await db('vendors').where({ id: vendor.id }).del();
    await db.destroy();
  });

  test('lists the approved changes inside the window, oldest first, and the current price', async () => {
    const result = await executeProcurementTool('get_price_trends', { product_name: product.name });
    expect(result).toMatchObject({
      product: product.name,
      days_analyzed: 90,
      current_prices: [{ vendor: vendor.name, price: 54, previous: 50, change: 4 }],
    });
    expect(result.price_history.map((row) => [row.vendor, row.old_price, row.new_price, row.change_pct]))
      .toEqual([[vendor.name, 50, 52, 8], [vendor.name, 50, 54, 8]]);
  });
});
