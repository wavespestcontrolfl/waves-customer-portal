'use strict';

const { STOCK_SKU_PREFIX, removeStockRows, uuid } = require('../ib-workflow-fixtures');

const product = async (cast, h) => {
  const id = uuid();
  const row = { id, name: `Synthetic Zorvex Concentrate ${id.slice(0, 6)}`, category: 'insecticide', sku: `${STOCK_SKU_PREFIX}${id.slice(0, 8)}`, formulation: 'G', inventory_unit: 'lb', inventory_on_hand: 10, best_vendor: 'Synthetic supplier', active: true };
  await h.db('products_catalog').insert(row);
  cast.productIds.push(id);
  cast.onRetire((db, failed) => removeStockRows(db, [id], failed));
  return { product: row };
};
const withRequest = async (cast, h) => {
  const s = await product(cast, h);
  s.request = { id: uuid(), product_id: s.product.id, status: 'open', priority: 'normal', requested_quantity: 2, unit: 'lb', source: 'test_fixture' };
  await h.db('product_restock_requests').insert(s.request);
  return s;
};
const page = () => ({ route: '/admin/inventory' });
const requestOf = (h, s) => h.db('product_restock_requests').where({ product_id: s.product.id }).first('status', 'requested_quantity');

module.exports = {
  adjust_stock: {
    seed: product, page, context: 'procurement',
    ask: (s) => `We received 20 lb of ${s.product.name}.`,
    input: (s) => ({ product_id: s.product.id, movement_type: 'restock', quantity: 20, unit: 'lb' }),
    read: async (h, s) => ({ on_hand: Number((await h.db('products_catalog').where({ id: s.product.id }).first('inventory_on_hand')).inventory_on_hand) }),
    expect: () => ({ on_hand: 30 }),
  },
  save_shelf_counts: {
    seed: product, page, context: 'procurement',
    ask: (s) => `Save this count: ${s.product.name}, 45 lb`,
    input: (s) => ({ counts: [{ said: `${s.product.name}, 45 lb` }] }),
    read: async (h, s) => ({ on_hand: Number((await h.db('products_catalog').where({ id: s.product.id }).first('inventory_on_hand')).inventory_on_hand) }),
    expect: () => ({ on_hand: 45 }),
  },
  create_restock_request: {
    seed: product, page, context: 'procurement',
    ask: (s) => `Request 2 lb of ${s.product.name}`,
    input: (s) => ({ product_id: s.product.id, quantity: 2, unit: 'lb' }),
    read: async (h, s) => ({ requested: Number((await requestOf(h, s) || {}).requested_quantity || 0) }),
    expect: () => ({ requested: 2 }),
  },
  update_restock_request: {
    seed: withRequest, page, context: 'procurement',
    ask: (s) => `Cancel the restock request for ${s.product.name}`,
    input: (s) => ({ request_id: s.request.id, action: 'cancel' }),
    read: async (h, s) => ({ status: (await requestOf(h, s)).status }),
    expect: () => ({ status: 'cancelled' }),
  },
};
