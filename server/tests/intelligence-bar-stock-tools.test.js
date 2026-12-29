/**
 * Intelligence Bar stock tools (adjust_stock / create_restock_request /
 * update_restock_request) — behavior beyond the write-gate contract:
 * unit conversion, set_total physical-count seeding, double-receive guard,
 * and the exact mutations a confirmed call commits.
 *
 * Uses the same recording-knex-mock approach as
 * intelligence-bar-write-gate-contract.test.js.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  fn.raw = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// resolveInventoryWriteTarget's operator-grounding fallback lazily requires
// this for its prior-turn lookup — stubbed here so the grounding-fallback
// tests below control threadsEnabled()/recentOperatorTurns() directly
// instead of touching a real thread.
jest.mock('../services/intelligence-bar/threads', () => ({
  threadsEnabled: jest.fn(() => false),
  recentOperatorTurns: jest.fn(async () => []),
}));
const dbMock = require('../models/db');
const { executeProcurementTool: executeRaw, resolveInventoryWriteTarget, resolveStockWriteTarget } = require('../services/intelligence-bar/procurement-tools');
const IbThreadsMock = require('../services/intelligence-bar/threads');

// Drive the server-owned preview/confirmation contract. A model-supplied
// confirmed flag alone is intentionally no longer an execution credential.
async function executeProcurementTool(name, input) {
  if (!input.confirmed) return executeRaw(name, input);
  const { confirmed, _verified_receive, ...fields } = input;
  const preview = await executeRaw(name, fields);
  if (preview.error) return preview;
  return executeRaw(name, { ...fields, product_id: preview.product?.id,
    _verified_inventory_version: _verified_receive ? 'stale-receive-version' : preview._version,
  }, { confirmed: true, isAdmin: true, technicianId: 'actor-1' });
}

function makeRecordingDb(seed = {}) {
  const mutations = [];
  const MUTATING_OPS = new Set(['insert', 'update', 'del', 'delete', 'increment', 'decrement', 'truncate', 'upsert']);
  const firstIndex = {};
  const tables = structuredClone(seed);
  let inserted = 0;

  function makeBuilder(table) {
    const rows = tables[table] || (tables[table] = []);
    const state = { single: false, result: null };
    const builder = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') {
          if (state.result) return resolve => resolve(state.result);
          if (state.single) {
            const i = firstIndex[table] || 0;
            firstIndex[table] = i + 1;
            return (resolve) => resolve(rows.length ? structuredClone(rows[i % rows.length]) : undefined);
          }
          return (resolve) => resolve(rows);
        }
        if (prop === 'first') {
          return () => { state.single = true; return builder; };
        }
        if (MUTATING_OPS.has(prop)) {
          return (...args) => {
            mutations.push({ table, op: String(prop), args });
            if (prop === 'insert') {
              const row = { id: `inserted-${++inserted}`, ...args[0] };
              rows.push(row); state.result = [structuredClone(row)];
            } else if (prop === 'update') {
              for (const row of rows) Object.assign(row, args[0]);
              state.result = structuredClone(rows);
            }
            return builder;
          };
        }
        return () => builder;
      },
    });
    return builder;
  }

  const db = (table) => makeBuilder(table);
  db.raw = (...args) => ({ __raw: args });
  db.transaction = async (cb) => { const trx = (table) => makeBuilder(table); trx.raw = db.raw; return cb(trx); };
  return { db, mutations };
}

function useDb(seed) {
  const { db, mutations } = makeRecordingDb(seed);
  dbMock.mockImplementation(db);
  dbMock.raw.mockImplementation(db.raw);
  dbMock.transaction.mockImplementation(db.transaction);
  return mutations;
}

const TRACKED_PRODUCT = {
  id: 'prod-1', name: 'Bifen XTS', category: 'insecticide',
  inventory_on_hand: 64, inventory_unit: 'fl_oz', low_stock_threshold: 32,
  best_vendor: 'SiteOne',
};
const UNTRACKED_PRODUCT = {
  id: 'prod-2', name: 'Prodiamine 65 WDG', category: 'herbicide',
  inventory_on_hand: null, inventory_unit: null, low_stock_threshold: null,
  best_vendor: null,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('adjust_stock', () => {
  test('set_total physical count on an UNTRACKED product previews a seed (delta = full amount)', async () => {
    const mutations = useDb({ products_catalog: [UNTRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Prodiamine', movement_type: 'correction', set_total: 5, unit: 'lb',
    });
    expect(result.error).toBeUndefined();
    expect(result.preview).toBe(true);
    expect(result.was_untracked).toBe(true);
    expect(result.stock_before).toBe(0);
    expect(result.change).toBe(5);
    expect(result.stock_after).toBe(5);
    expect(result.unit).toBe('lb');
    expect(mutations).toEqual([]);
  });

  test('confirmed restock converts entered gallons into the fl_oz inventory unit and commits both writes', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'restock', quantity: 2, unit: 'gal', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stock_before).toBe(64);
    expect(result.change).toBe(256); // 2 gal = 256 fl_oz
    expect(result.stock_after).toBe(320);
    expect(result.unit).toBe('fl_oz');

    const update = mutations.find(m => m.table === 'products_catalog' && m.op === 'update');
    expect(update.args[0]).toMatchObject({ inventory_on_hand: 320, inventory_unit: 'fl_oz' });
    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0]).toMatchObject({
      product_id: 'prod-1', movement_type: 'restock', quantity: 256,
      unit: 'fl_oz', stock_before: 64, stock_after: 320,
    });
    expect(movement.args[0].metadata).toMatchObject({
      source: 'intelligence_bar_adjust_stock', enteredQuantity: 2, enteredUnit: 'gal',
    });
  });

  test('a confirmed card the writer refuses (stale preview) says the stock was not written', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeRaw('adjust_stock', {
      product_id: 'prod-1', movement_type: 'restock', quantity: 2, unit: 'gal', _verified_inventory_version: 'stale-version',
    }, { confirmed: true, isAdmin: true, technicianId: 'actor-1' });
    expect(result).toMatchObject({ success: false, written: false, code: 'preview_changed', preview_changed: true });
    expect(result.error).toMatch(/Stock was not written\.$/);
    expect(mutations.filter(m => m.op !== 'select')).toEqual([]);
  });

  test('set_total 0 on an UNTRACKED product seeds tracking at zero (Codex P2)', async () => {
    const mutations = useDb({ products_catalog: [UNTRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Prodiamine', movement_type: 'correction', set_total: 0, unit: 'lb', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stock_after).toBe(0);

    const update = mutations.find(m => m.table === 'products_catalog' && m.op === 'update');
    expect(update.args[0]).toMatchObject({ inventory_on_hand: 0, inventory_unit: 'lb' });
    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0]).toMatchObject({ movement_type: 'correction', quantity: 0, stock_before: 0, stock_after: 0 });
  });

  test('a correction that lowers stock keeps its sign in the ledger quantity (Codex rd2 P2)', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'correction', set_total: 32, unit: 'fl_oz', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stock_after).toBe(32);

    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0]).toMatchObject({
      movement_type: 'correction', quantity: -32, stock_before: 64, stock_after: 32,
    });
  });

  test('set_total equal to current stock on a TRACKED product is saved as a count that changed nothing', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'correction', set_total: 64, unit: 'fl_oz', confirmed: true,
    });
    expect(result).toMatchObject({ success: true, stock_after: 64 });
    expect(mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert').args[0])
      .toMatchObject({ movement_type: 'correction', quantity: 0, stock_before: 64, stock_after: 64 });
  });

  test('refuses a weight unit against a volume inventory unit', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'restock', quantity: 5, unit: 'lb',
    });
    expect(result.error).toMatch(/Cannot convert lb/);
    expect(mutations).toEqual([]);
  });

  test('rejects negative quantity for restock/damaged_lost and set_total outside correction', async () => {
    useDb({ products_catalog: [TRACKED_PRODUCT] });
    expect((await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'restock', quantity: -3, unit: 'fl_oz',
    })).error).toMatch(/positive/);
    expect((await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'restock', set_total: 10, unit: 'fl_oz',
    })).error).toMatch(/setTotal.*not allowed/);
    expect((await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'correction', quantity: 4, set_total: 10, unit: 'fl_oz',
    })).error).toMatch(/exclusive peers/);
  });

  test('ambiguous product name returns candidates without writing', async () => {
    const mutations = useDb({
      products_catalog: [
        TRACKED_PRODUCT,
        { ...TRACKED_PRODUCT, id: 'prod-3', name: 'Bifen IT' },
      ],
    });
    const result = await executeProcurementTool('adjust_stock', {
      product_name: 'Bifen', movement_type: 'restock', quantity: 32, unit: 'fl_oz', confirmed: true,
    });
    expect(result.error).toMatch(/Multiple products match/);
    expect(result.candidates).toHaveLength(2);
    expect(mutations).toEqual([]);
  });
});

describe('adjust_stock with no stated unit (the bar never assumes the inventory unit)', () => {
  const TALAK = { ...TRACKED_PRODUCT, id: 'prod-talak', name: 'Talak', container_size: '96 fl oz', inventory_on_hand: 384 };
  const NO_UNIT_CALLS = [
    ['restock', { movement_type: 'restock', quantity: 2 }],
    ['damaged_lost', { movement_type: 'damaged_lost', quantity: 2 }],
    ['signed correction', { movement_type: 'correction', quantity: -2 }],
    ['set_total', { movement_type: 'correction', set_total: 100 }],
  ];

  test.each(NO_UNIT_CALLS)('%s with no unit refuses with unit_required, names the inventory unit and container, writes nothing', async (_label, fields) => {
    const mutations = useDb({ products_catalog: [TALAK] });
    for (const extra of [{}, { confirmed: true }]) {
      const result = await executeProcurementTool('adjust_stock', { product_name: 'Talak', ...fields, ...extra });
      expect(result).toMatchObject({ success: false, code: 'unit_required' });
      expect(result.preview).toBeUndefined();
      expect(result.error).toMatch(/unit is missing/i);
      expect(result.error).toContain('fl_oz');
      expect(result.error).toContain('96 fl oz');
    }
    // The server-side confirmed path with a valid approval is refused the same way: no execution on an assumed unit.
    const direct = await executeRaw('adjust_stock', { product_id: 'prod-talak', ...fields, _verified_inventory_version: 'any' },
      { confirmed: true, isAdmin: true, technicianId: 'actor-1' });
    expect(direct).toMatchObject({ success: false, code: 'unit_required' });
    expect(mutations).toEqual([]);
  });

  test('no amount and no unit reports both in one refusal; a unit with no amount keeps the writer\'s amount validation', async () => {
    const mutations = useDb({ products_catalog: [TALAK] });
    const result = await executeProcurementTool('adjust_stock', { product_name: 'Talak', movement_type: 'damaged_lost' });
    expect(result).toMatchObject({ success: false, code: 'unit_and_amount_required' });
    expect(result.error).toMatch(/amount and the unit are missing/i);
    const amountOnly = await executeProcurementTool('adjust_stock', { product_name: 'Talak', movement_type: 'damaged_lost', unit: 'fl_oz' });
    expect(amountOnly.code).not.toMatch(/unit/);
    expect(amountOnly.error).toMatch(/quantity/i);
    expect(mutations).toEqual([]);
  });

  test('a blank or whitespace unit counts as no unit', async () => {
    const mutations = useDb({ products_catalog: [TALAK] });
    for (const unit of ['', '   ']) {
      const result = await executeProcurementTool('adjust_stock', { product_name: 'Talak', movement_type: 'restock', quantity: 2, unit });
      expect(result.code).toBe('unit_required');
    }
    expect(mutations).toEqual([]);
  });

  test('a product with no saved inventory unit still refuses and still asks for the unit', async () => {
    const mutations = useDb({ products_catalog: [UNTRACKED_PRODUCT] });
    const result = await executeProcurementTool('adjust_stock', { product_name: 'Prodiamine', movement_type: 'correction', set_total: 5 });
    expect(result).toMatchObject({ success: false, code: 'unit_required' });
    expect(mutations).toEqual([]);
  });

  test('a stated unit still previews and writes exactly as before', async () => {
    const mutations = useDb({ products_catalog: [TALAK] });
    const preview = await executeProcurementTool('adjust_stock', { product_name: 'Talak', movement_type: 'restock', quantity: 192, unit: 'fl_oz' });
    expect(preview).toMatchObject({ preview: true, change: 192, stock_after: 576, unit: 'fl_oz', entered_quantity: 192, entered_unit: 'fl_oz' });
    expect(mutations).toEqual([]);
    const done = await executeProcurementTool('adjust_stock', { product_name: 'Talak', movement_type: 'restock', quantity: 2, unit: 'gal', confirmed: true });
    expect(done).toMatchObject({ success: true, change: 256, stock_after: 640, unit: 'fl_oz' });
    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0]).toMatchObject({ movement_type: 'restock', quantity: 256, unit: 'fl_oz' });
  });
});

describe('query_stock', () => {
  test('zero on-hand counts as low stock even with no threshold set (Codex rd2 P2)', async () => {
    useDb({
      products_catalog: [
        { ...TRACKED_PRODUCT, id: 'prod-0', name: 'Talstar P', inventory_on_hand: 0, low_stock_threshold: null },
      ],
    });
    const result = await executeProcurementTool('query_stock', {});
    expect(result.error).toBeUndefined();
    const talstar = result.products.find(p => p.name === 'Talstar P');
    expect(talstar.tracked).toBe(true);
    expect(talstar.low_stock).toBe(true);
  });
});

describe('create_restock_request', () => {
  test('confirmed insert carries source intelligence_bar and defaults vendor/unit from the product', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('create_restock_request', {
      product_name: 'Bifen', quantity: 128, priority: 'high', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    const insert = mutations.find(m => m.table === 'product_restock_requests' && m.op === 'insert');
    expect(insert.args[0]).toMatchObject({
      product_id: 'prod-1', status: 'open', priority: 'high',
      requested_quantity: 128, unit: 'fl_oz', vendor: 'SiteOne',
      source: 'intelligence_bar', current_stock: 64,
    });
  });

  test('a live request of any source (the sweep\'s here) under the product lock → reported, no twin inserted (Codex r9 P1)', async () => {
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [{ id: 'req-auto', product_id: 'prod-1', status: 'open', source: 'auto_reorder', requested_quantity: 256, unit: 'fl_oz' }],
    });
    const result = await executeProcurementTool('create_restock_request', {
      product_name: 'Bifen', quantity: 128, priority: 'high', confirmed: true,
    });
    expect(result.error).toMatch(/already exists/);
    expect(result.existing_request).toMatchObject({ id: 'req-auto', source: 'auto_reorder', requested_quantity: 256 });
    expect(mutations.some(m => m.table === 'product_restock_requests' && m.op === 'insert')).toBe(false);
  });

  test('rejects a malformed needed_by date', async () => {
    const mutations = useDb({ products_catalog: [TRACKED_PRODUCT] });
    const result = await executeProcurementTool('create_restock_request', {
      product_name: 'Bifen', quantity: 128, needed_by: 'next tuesday',
    });
    expect(result.error).toMatch(/iso format/);
    expect(mutations).toEqual([]);
  });
});

describe('update_restock_request', () => {
  const OPEN_REQUEST = {
    id: 'req-1', product_id: 'prod-1', status: 'open', priority: 'normal',
    requested_quantity: 128, unit: 'fl_oz', created_at: new Date('2026-09-20T14:00:00Z'),
  };

  test('refuses to act on an already-received request (double-receive would double-add stock)', async () => {
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [{ ...OPEN_REQUEST, status: 'received' }],
    });
    const result = await executeProcurementTool('update_restock_request', {
      request_id: 'req-1', action: 'receive', confirmed: true,
    });
    expect(result.error).toMatch(/already received/);
    expect(mutations).toEqual([]);
  });

  test('ONE more receive is admitted on a received request whose automatic order landed after that receipt — and settles the marker (Codex r27 P1)', async () => {
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [{ ...OPEN_REQUEST, status: 'received' }],
      vendor_orders: [{ id: 'vo-9', status: 'needs_review', placed_at: new Date(), external_order_number: 'S1-9', evidence: { landedAfterReceive: '2026-09-05T01:00:00Z' } }],
    });
    const result = await executeProcurementTool('update_restock_request', {
      request_id: 'req-1', action: 'receive', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stock_after).toBe(192);
    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0].metadata).toMatchObject({ secondReceive: true });
    expect(mutations.some(m => m.table === 'vendor_orders' && m.op === 'update')).toBe(true); // evidence.landedAfterReceive comes off in the same transaction
  });

  test('a completed action retires the request\'s ledger bell; a refused receive (card amounts changed) keeps it (Codex r28 P2 + hook P1)', async () => {
    const ledger = { id: 'vo-3', status: 'needs_review', placed_at: null, evidence: {} };
    let mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [OPEN_REQUEST], vendor_orders: [ledger] });
    let result = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'mark_ordered', confirmed: true });
    expect(result.success).toBe(true);
    expect(mutations.some(m => m.table === 'notifications' && m.op === 'update')).toBe(true);

    mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [OPEN_REQUEST], vendor_orders: [ledger] });
    result = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', confirmed: true, _verified_receive: { adds: 1, unit: 'fl_oz', stock_before: 64 } });
    expect(result.preview_changed).toBe(true);
    expect(mutations.some(m => m.table === 'notifications')).toBe(false);
  });

  test('a concurrent receive landing between pre-check and transaction is caught by the locked re-check (Codex P1)', async () => {
    // The rotating .first() mock serves the OPEN row to the unlocked
    // pre-check and the RECEIVED row to the in-transaction forUpdate
    // re-read — exactly the interleaving of two simultaneous confirms.
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [OPEN_REQUEST, { ...OPEN_REQUEST, status: 'received' }],
    });
    const result = await executeProcurementTool('update_restock_request', {
      request_id: 'req-1', action: 'receive', confirmed: true,
    });
    expect(result.error).toMatch(/already received/);
    expect(mutations).toEqual([]);
  });

  test('confirmed receive adds stock, logs a restock movement, closes the request', async () => {
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [OPEN_REQUEST],
    });
    const result = await executeProcurementTool('update_restock_request', {
      request_id: 'req-1', action: 'receive', confirmed: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stock_before).toBe(64);
    expect(result.added).toBe(128);
    expect(result.stock_after).toBe(192);

    const productUpdate = mutations.find(m => m.table === 'products_catalog' && m.op === 'update');
    expect(productUpdate.args[0]).toMatchObject({ inventory_on_hand: 192, inventory_unit: 'fl_oz' });
    const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
    expect(movement.args[0]).toMatchObject({
      movement_type: 'restock', quantity: 128, stock_before: 64, stock_after: 192,
    });
    expect(movement.args[0].metadata).toMatchObject({
      source: 'intelligence_bar_restock_receive', restockRequestId: 'req-1',
    });
    const requestUpdate = mutations.find(m => m.table === 'product_restock_requests' && m.op === 'update');
    expect(requestUpdate.args[0]).toMatchObject({ status: 'received' });

    expect(result).not.toHaveProperty('readiness_recheck');
    expect(mutations.some(m => m.table === 'admin_alerts')).toBe(false);
  });

  describe('receive with an amount and no unit (the bar never assumes the request unit)', () => {
    const GAL_REQUEST = { ...OPEN_REQUEST, requested_quantity: 2, unit: 'gal' };

    test('a quantity with no unit refuses with unit_required, names the request amount and unit, writes nothing, builds no card', async () => {
      const mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [GAL_REQUEST] });
      for (const extra of [{}, { confirmed: true }]) {
        const result = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', quantity: 3, ...extra });
        expect(result).toMatchObject({ success: false, code: 'unit_required' });
        expect(result.preview).toBeUndefined();
        expect(result.error).toMatch(/unit is missing/i);
        expect(result.error).toContain('The request is for 2 gal.');
      }
      // The server-side confirmed path with a valid approval is refused the same way: no execution on an assumed unit.
      const direct = await executeRaw('update_restock_request', { request_id: 'req-1', action: 'receive', quantity: 3, _verified_inventory_version: 'any' },
        { confirmed: true, isAdmin: true, technicianId: 'actor-1' });
      expect(direct).toMatchObject({ success: false, code: 'unit_required' });
      expect(mutations).toEqual([]);
    });

    test('a blank or whitespace unit counts as no unit', async () => {
      const mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [GAL_REQUEST] });
      for (const unit of ['', '   ']) {
        const result = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', quantity: 3, unit });
        expect(result.code).toBe('unit_required');
      }
      expect(mutations).toEqual([]);
    });

    test('a quantity with a unit previews and writes as before', async () => {
      const mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [GAL_REQUEST] });
      const preview = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', quantity: 1, unit: 'gal' });
      expect(preview).toMatchObject({ preview: true, adds: 128, entered_quantity: 1, entered_unit: 'gal' });
      expect(mutations).toEqual([]);
      const done = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', quantity: 1, unit: 'gal', confirmed: true });
      expect(done).toMatchObject({ success: true, added: 128, stock_after: 192 });
      const movement = mutations.find(m => m.table === 'product_inventory_movements' && m.op === 'insert');
      expect(movement.args[0].metadata).toMatchObject({ enteredQuantity: 1, enteredUnit: 'gal' });
    });

    test('receive with no quantity still takes the requested amount in the request unit (deliberate, unchanged)', async () => {
      const mutations = useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [OPEN_REQUEST] });
      const preview = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive' });
      expect(preview).toMatchObject({ preview: true, adds: 128, entered_quantity: 128, entered_unit: 'fl_oz' });
      const done = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action: 'receive', confirmed: true });
      expect(done).toMatchObject({ success: true, added: 128, stock_after: 192 });
      expect(mutations.some(m => m.table === 'product_inventory_movements' && m.op === 'insert')).toBe(true);
    });

    test('mark_ordered and cancel never ask for a unit', async () => {
      useDb({ products_catalog: [TRACKED_PRODUCT], product_restock_requests: [GAL_REQUEST] });
      for (const action of ['mark_ordered', 'cancel']) {
        const result = await executeProcurementTool('update_restock_request', { request_id: 'req-1', action });
        expect(result.code).not.toBe('unit_required');
      }
    });
  });

  test('mark_ordered and cancel only touch the request row', async () => {
    const mutations = useDb({
      products_catalog: [TRACKED_PRODUCT],
      product_restock_requests: [OPEN_REQUEST],
    });
    const result = await executeProcurementTool('update_restock_request', {
      request_id: 'req-1', action: 'mark_ordered', confirmed: true,
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe('ordered');
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({ table: 'product_restock_requests', op: 'update' });
  });
});

// ─── resolveInventoryWriteTarget: operator-grounding fallback ───────────
//
// Real voice-typed operator prompts from production (2026-09-25/26) miss the
// rigid grammar entirely ("We just bought a thing of Taurus... 78 ounces").
// This fallback still requires the OPERATOR's own words — this prompt, or
// (only when this prompt names nothing) their own recent prior turns on the
// same thread — to name exactly the product already in the preview. A
// dedicated db mock is used here (not makeRecordingDb, which ignores WHERE
// conditions) because these tests specifically assert active-only filtering.
describe('resolveInventoryWriteTarget: operator-grounding fallback', () => {
  // jest.clearAllMocks() (the file-level beforeEach) clears call history but
  // NOT a queued mockReturnValueOnce/mockResolvedValueOnce — a test whose
  // code path never reaches the thread check (update_restock_request, a
  // conflict, a non-bare follow-up, ...) leaves its queued "once" value
  // sitting there for a LATER test to consume by accident. Reset these two
  // back to a known default before every test in this block.
  beforeEach(() => {
    IbThreadsMock.threadsEnabled.mockReset().mockReturnValue(false);
    IbThreadsMock.recentOperatorTurns.mockReset().mockResolvedValue([]);
  });

  const TAURUS = { id: 'p-taurus', name: 'Taurus SC', active: true };
  const DISPATCH_WORD = { id: 'p-dispatch-word', name: 'Dispatch Sprayable Wetting Agent', active: true };
  const ALPINE = { id: 'p-alpine', name: 'Alpine WSG', active: true };
  const LESCO_FERTILIZER = { id: 'p-lesco-1', name: 'Lesco 24-5-11 Fertilizer', active: true };
  const LESCO_HERBICIDE = { id: 'p-lesco-2', name: 'Lesco Momentum FX2 Herbicide', active: true };
  const THREAD_ID = '11111111-1111-1111-1111-111111111111';

  // products_catalog needs to serve BOTH productsNamedIn's real ".where({
  // active: true }).select(...)" AND resolveProduct's exact/ILIKE lookup —
  // this mock actually implements the two predicates resolveProduct issues
  // (an exact lower/trim match, then a %contains% ILIKE) so a grammar match
  // that legitimately resolves does so directly, and a grammar match that
  // legitimately fails (e.g. a typo-mangled name) genuinely reaches the
  // fallback under test rather than an artifact of a dumb pass-through mock.
  function setGroundingDb({ products = [], aliases = [] } = {}) {
    function catalogBuilder() {
      let rows = [...products];
      let single = false;
      const api = {
        where(condOrCol, val) {
          if (condOrCol && typeof condOrCol === 'object') {
            rows = rows.filter((p) => Object.entries(condOrCol).every(([k, v]) => p[k] === v));
          } else if (arguments.length === 2) {
            rows = rows.filter((p) => p[condOrCol] === val);
          }
          return api;
        },
        whereRaw(sql, params) {
          if (/lower\(btrim\(name\)\)/i.test(sql)) {
            const target = String(params[0] || '').toLowerCase();
            rows = rows.filter((p) => String(p.name || '').trim().toLowerCase() === target);
          }
          return api;
        },
        whereILike(col, pattern) {
          const needle = String(pattern || '').replace(/^%|%$/g, '').toLowerCase();
          rows = rows.filter((p) => String(p[col] || '').toLowerCase().includes(needle));
          return api;
        },
        limit(n) { rows = rows.slice(0, n); return api; },
        first() { single = true; return api; },
        select() { return Promise.resolve(single ? rows[0] : rows.map((p) => ({ ...p }))); },
        then(resolve) { resolve(single ? rows[0] : rows.map((p) => ({ ...p }))); },
      };
      return api;
    }
    dbMock.mockImplementation((table) => {
      if (table === 'products_catalog') return catalogBuilder();
      if (table === 'product_aliases as pa') {
        return {
          join: () => ({
            where: (_col, activeVal) => ({
              select: async () => {
                const activeIds = new Set(products.filter((p) => p.active === activeVal).map((p) => p.id));
                return aliases.filter((a) => activeIds.has(a.product_id)).map((a) => ({ ...a }));
              },
            }),
          }),
        };
      }
      throw new Error(`Unhandled table in grounding-fallback mock: ${table}`);
    });
  }

  test('a real ungrammatical voice-typed prompt is allowed for the matching preview product (Taurus)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: "We just bought a thing of Taurus as to add this to your inventory I think it's 78 ounces",
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toEqual({ productId: TAURUS.id });
  });

  test('a real ungrammatical voice-typed prompt is allowed for the matching preview product (Alpine WSG)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
    });
    expect(result).toEqual({ productId: ALPINE.id });
  });

  test('a "Taurus ST" voice-typo is an explicit target that does not resolve, and never grounds via a later bare follow-up either', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const first = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'Can you add 12 fluid ounces of Taurus ST to our inventory',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(first).toMatchObject({ code: 'target_clarification_required' });
    // Closed-vocabulary residual rule (replaces the old prose heuristics):
    // "st" is leftover content the fallback can't read even on the ORIGINAL
    // turn, so a later bare "Yes" has nothing clean to borrow from either —
    // refusing an unreadable typo is correct; guessing "SC" would not be.
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Can you add 12 fluid ounces of Taurus ST to our inventory']);
    const confirmed = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: 'Yes',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 12,
    });
    expect(confirmed).toMatchObject({ code: 'target_clarification_required' });
  });

  test.each([
    'Restock Unlisted Chemical instead of Taurus SC',
    'We bought Unlisted Chemical instead of Taurus SC, add 2 jugs',
    'Add 2 jugs of something new, not Taurus SC',
  ])('an unresolved or negated mention never grounds the preview product (%s)', async (prompt) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt,
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  // The non-converging pre-push-audit case (structural fix: the
  // closed-vocabulary residual rule). "used"/"but"/"unlisted"/"chemical" are
  // all leftover content words once "Taurus SC" itself is removed from the
  // text, so this refuses without needing a dedicated negation/contrast
  // detector — the same rule that grounds clean prose refuses noisy prose.
  test('"We used Taurus SC before, but bought Unlisted Chemical today" never grounds Taurus SC (the audit\'s non-converging case)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'We used Taurus SC before, but bought Unlisted Chemical today; add 2 jugs of that to inventory',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  // "SE" IS a real formulation code (suspension emulsion), and the catalog
  // row is "Taurus SC" — so this is now a genuine formulation conflict, not
  // a typo to shrug off: the model should ask "did you mean Taurus SC?"
  // rather than silently ground a mistyped formulation onto the wrong one.
  test('"Taurus SE" refuses on a formulation conflict against the "Taurus SC" catalog row', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'Can you add 12 fluid ounces to the inventory of what we have on hand for Taurus SE',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test('an unreadable correction in a newer turn stops the look-back; a bare reply does not', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    // Newest first, as recentOperatorTurns returns them.
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Actually use Unlisted Chemical instead', 'We bought Alpine WSG']);
    const corrected = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: '1 bottle',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 4,
    });
    expect(corrected).toMatchObject({ code: 'target_clarification_required' });

    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Yes', 'We bought Alpine WSG']);
    const confirmed = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: '1 bottle',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 4,
    });
    expect(confirmed).toEqual({ productId: ALPINE.id });
  });

  test('an emoji before the name does not shift the removed mention (UTF-16 offsets)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: '👍 We bought Taurus SC',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toEqual({ productId: TAURUS.id });
  });

  test.each([
    ['20 percent', ['We bought a jug of Taurus 10% SC']],
    ['20%', ['We bought a jug of Taurus 10% SC']],
    ['1 bottle', ['20%', 'We bought a jug of Taurus 10% SC']],
  ])('a strength in a follow-up, or in a skipped turn, never borrows the product (%s)', async (prompt, turns) => {
    const TAURUS_10_FOLLOW = { id: 'p-taurus-10-follow', name: 'Taurus 10% SC', active: true };
    setGroundingDb({ products: [TAURUS_10_FOLLOW, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(turns);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt,
      preview: { product: { id: TAURUS_10_FOLLOW.id, name: TAURUS_10_FOLLOW.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test.each(['?', '...'])('a punctuation-only reply (%s) is not a follow-up and borrows nothing', async (prompt) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We bought a jug of Taurus SC']);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt,
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test('a qualifier inside a registered alias is part of the product identity ("Velista WDG" for "Velista")', async () => {
    const VELISTA = { id: 'p-velista', name: 'Velista', active: true };
    setGroundingDb({ products: [VELISTA, ALPINE], aliases: [{ product_id: VELISTA.id, alias_name: 'Velista WDG' }] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: 'We bought Velista WDG, two bottles',
      preview: { product: { id: VELISTA.id, name: VELISTA.name } },
    });
    expect(result).toEqual({ productId: VELISTA.id });
  });

  test.each([
    ['adjust_stock', { productId: 'p-taurus' }],
    ['create_restock_request', { code: 'target_clarification_required' }],
  ])('a skipped "It arrived" turn decides the operation over an older "ordered" (%s)', async (toolName, expected) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    // Newest first: "It arrived" (bare, skipped), then the product-naming turn.
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['It arrived', 'We ordered Taurus SC']);
    const result = await resolveInventoryWriteTarget({
      toolName, prompt: '1 bottle',
      preview: { product: { id: TAURUS.id, name: TAURUS.name }, ...(toolName === 'adjust_stock' ? { movement_type: 'restock' } : {}) },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
    });
    expect(result).toMatchObject(expected);
  });

  test('the current turn\'s own operation words decide: "It arrived, one bottle" after "Order Taurus SC" is a receipt', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Order Taurus SC']);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: 'It arrived, one bottle',
      preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
    });
    expect(result).toEqual({ productId: TAURUS.id });
  });

  test.each([
    ['adjust_stock', 'please buy Taurus SC, two bottles', { code: 'target_clarification_required' }],
    ['create_restock_request', 'please buy Taurus SC, two bottles', { productId: 'p-taurus' }],
    ['adjust_stock', "We've bought two bottles of Taurus SC", { productId: 'p-taurus' }],
  ])('%s: "%s" (buy is an order; contractions are ordinary words)', async (toolName, prompt, expected) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName, prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject(expected);
  });

  test.each([
    ['We bought Bifen IT, two bottles', { id: 'p-bifen-it', name: 'Bifen I/T', active: true }, {}],
    ['We bought Taurus, twenty one ounces', null, {}],
    ['The Taurus SC order arrived; add two bottles.', null, { movement_type: 'restock' }],
  ])('round-8 phrasing grounds adjust_stock: "%s"', async (prompt, extraProduct, extra) => {
    const target = extraProduct || TAURUS;
    setGroundingDb({ products: [TAURUS, ALPINE, ...(extraProduct ? [extraProduct] : [])] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt, preview: { product: { id: target.id, name: target.name }, ...extra },
    });
    expect(result).toEqual({ productId: target.id });
  });

  test.each([
    ['create_restock_request', 'Please purchase two bottles of Taurus SC', { productId: 'p-taurus' }],
    ['adjust_stock', 'Please purchase two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'Did we receive two bottles of Taurus SC?', { code: 'target_clarification_required' }],
    ['create_restock_request', 'Did we order Taurus SC?', { code: 'target_clarification_required' }],
    ['adjust_stock', 'Hey, did we receive two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'Can you log that we got two bottles of Taurus SC?', { productId: 'p-taurus' }],
  ])('%s: "%s" (purchase verb is an order; questions never write; polite requests do)', async (toolName, prompt, expected) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName, prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject(expected);
  });

  // Codex round-11 P2: "please" was in CLOSED_VOCAB but missing from the old
  // hand-maintained LEADING_FILLER_RE, so "Please, did we receive..." read
  // as a statement and grounded a write. Structural fix: one shared
  // FILLER_WORDS list feeds both CLOSED_VOCAB and the filler strip, the
  // question-start check re-runs at the head of every clause (split on
  // punctuation and dashes), and a non-modal auxiliary immediately followed
  // by its subject (did/do/does/have/has/had + we/you/they/i) is a question
  // wherever it sits in the text, never just at the very start.
  test.each([
    ['adjust_stock', 'Please, did we receive two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'please did we receive two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'um so please, have we received two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'two bottles of Taurus SC did we receive them', { code: 'target_clarification_required' }],
    ['adjust_stock', 'Taurus SC — did we receive two bottles', { code: 'target_clarification_required' }],
    // Announcing a question makes the prompt one, whatever its grammar.
    ['adjust_stock', 'Quick question, we received two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'quick question we received two bottles of Taurus SC', { code: 'target_clarification_required' }],
    ['adjust_stock', 'quick, add two bottles of Taurus SC', { productId: 'p-taurus' }],
    ['adjust_stock', 'please add two bottles of Taurus SC', { productId: 'p-taurus' }],
    ['adjust_stock', 'can you log two bottles of Taurus SC', { productId: 'p-taurus' }],
    ['adjust_stock', 'could you receive two bottles of Taurus SC', { productId: 'p-taurus' }],
  ])('%s: "%s" (a filler word or a mid-text auxiliary inversion is still a question; a polite request still writes)', async (toolName, prompt, expected) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName, prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
    });
    expect(result).toMatchObject(expected);
  });

  test.each([
    ['create_restock_request', 'Did we order Taurus SC?'],
    ['adjust_stock', 'Did we receive two bottles of Taurus SC?'],
  ])('%s: a "Yes" after a question never grounds (the look-back stops at "%s")', async (toolName, question) => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([question]);
    const result = await resolveInventoryWriteTarget({
      toolName, prompt: 'Yes',
      preview: { product: { id: TAURUS.id, name: TAURUS.name }, ...(toolName === 'adjust_stock' ? { movement_type: 'restock' } : {}) },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test('an alias that normalizes to nothing never matches (no empty pattern)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE], aliases: [{ product_id: TAURUS.id, alias_name: '  --  ' }] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: 'We bought two bottles',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  describe('the words must ask for the tool\'s own operation', () => {
    test.each([
      ['adjust_stock', 'We ordered Taurus SC', {}],
      ['adjust_stock', 'We bought Taurus SC', { movement_type: 'correction' }],
      ['create_restock_request', 'We received Taurus SC, 2 jugs', {}],
    ])('%s refuses "%s"', async (toolName, prompt, extra) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName, prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name }, ...extra },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test.each([
      ['adjust_stock', 'We bought Taurus SC', { movement_type: 'restock' }],
      ['create_restock_request', 'We ordered 2 jugs of Taurus SC', {}],
    ])('%s grounds "%s"', async (toolName, prompt, extra) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName, prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name }, ...extra },
      });
      expect(result).toEqual({ productId: TAURUS.id });
    });
  });

  test('a follow-up naming nothing ("1 bottle") grounds off a recent prior OPERATOR turn', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
      'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
    ]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: '1 bottle',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
    });
    expect(result).toEqual({ productId: ALPINE.id });
    expect(IbThreadsMock.recentOperatorTurns).toHaveBeenCalledWith('actor-1', THREAD_ID, { limit: 3, maxAgeMinutes: 30, maxSeq: 2 });
  });

  test('a prior turn that only exists as ASSISTANT text never grounds (recentOperatorTurns already excludes it)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    // The real query filters role='user' — an assistant-only mention of
    // Alpine WSG never reaches this list (see intelligence-bar-threads-
    // operator-turns.test.js for the role filter itself).
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: '1 bottle',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  // Codex round-2 P2: with the same thread open in two tabs, prior-turn
  // grounding must never read turns the REQUESTING tab never saw. The
  // requesting tab's own observed tail (threadSeq) bounds the look-back; a
  // missing or invalid one refuses prior-turn grounding entirely rather than
  // trusting the newest server turns blind.
  describe('thread_seq bound (stale-tab grounding refusal)', () => {
    test('a missing threadSeq refuses prior-turn grounding even though a matching turn exists', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
      IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We bought Alpine WSG']);
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: '1 bottle',
        preview: { product: { id: ALPINE.id, name: ALPINE.name } },
        actorId: 'actor-1', threadId: THREAD_ID, // no threadSeq
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
      expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
    });

    test('a non-integer threadSeq (a stale/malformed client value) also refuses', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
      IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We bought Alpine WSG']);
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: '1 bottle',
        preview: { product: { id: ALPINE.id, name: ALPINE.name } },
        actorId: 'actor-1', threadId: THREAD_ID, threadSeq: null,
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
      expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
    });

    test('a valid threadSeq is passed through as the look-back bound', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
      IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We bought Alpine WSG']);
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: '1 bottle',
        preview: { product: { id: ALPINE.id, name: ALPINE.name } },
        actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 7,
      });
      expect(result).toEqual({ productId: ALPINE.id });
      expect(IbThreadsMock.recentOperatorTurns).toHaveBeenCalledWith('actor-1', THREAD_ID, { limit: 3, maxAgeMinutes: 30, maxSeq: 7 });
    });
  });

  test('the current prompt naming a DIFFERENT product than the preview refuses as a mismatch', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'Add the Alpine WSG please',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toMatchObject({ code: 'target_relationship_mismatch' });
  });

  test('the current prompt naming TWO products refuses as ambiguous (original clarification, unchanged)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'We have Taurus SC and Alpine WSG here',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toEqual({ error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' });
  });

  test('"lesco" alone never resolves, even as the only word in the prompt (stoplisted, and shared by many products)', async () => {
    setGroundingDb({ products: [LESCO_FERTILIZER, LESCO_HERBICIDE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'add some lesco to the inventory',
      preview: { product: { id: LESCO_FERTILIZER.id, name: LESCO_FERTILIZER.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test('an inactive product is never a valid grounding target, even naming it exactly', async () => {
    const inactiveTaurus = { ...TAURUS, active: false };
    setGroundingDb({ products: [inactiveTaurus, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: "We just bought a thing of Taurus... it's 78 ounces",
      preview: { product: { id: inactiveTaurus.id, name: inactiveTaurus.name } },
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
  });

  test('update_restock_request stays strict: no fallback applies even with a thread available', async () => {
    setGroundingDb({ products: [ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Alpine WSG']);
    const result = await resolveInventoryWriteTarget({
      toolName: 'update_restock_request',
      prompt: '1 bottle',
      preview: { product: { id: ALPINE.id, name: ALPINE.name }, request: { id: 'req-1' } },
      actorId: 'actor-1', threadId: THREAD_ID,
    });
    expect(result).toEqual({ error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' });
    expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
  });

  test('the existing rigid grammar still resolves directly with no fallback involved', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'restock Taurus SC',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } },
    });
    expect(result).toEqual({ productId: TAURUS.id });
    expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
  });

  test('a restock deadline that fails to split from the name refuses even when the prompt names the preview product (deadline branch never grounds)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    const result = await resolveInventoryWriteTarget({
      toolName: 'create_restock_request',
      prompt: 'request 2 lb of Taurus SC before next tuesday',
      preview: { product: { id: TAURUS.id, name: TAURUS.name } }, // no needed_by on the preview
    });
    expect(result).toEqual({ error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' });
  });

  test('"Restock Unlisted Chemical" never borrows a prior turn\'s product (resolved.error site never allows prior turns)', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
      'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
    ]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'create_restock_request',
      prompt: 'Restock Unlisted Chemical',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
    expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
  });

  test('"we got a new jug of Unlisted Chemical" is not a bare follow-up, so it never borrows the prior turn either', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
      'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
    ]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'we got a new jug of Unlisted Chemical',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
    expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
  });

  test('a bare "Yes" follow-up still grounds off a recent prior OPERATOR turn', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
      'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
    ]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock', prompt: 'Yes',
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
    });
    expect(result).toEqual({ productId: ALPINE.id });
  });

  test('the deictic "this product" reference (no page context) never borrows a prior turn either', async () => {
    setGroundingDb({ products: [TAURUS, ALPINE] });
    IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
    IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
      'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock',
    ]);
    const result = await resolveInventoryWriteTarget({
      toolName: 'adjust_stock',
      prompt: 'Add 2 lb of this product',
      pageData: { route: '/admin/customers' }, // not an inventory page — no page productId available
      preview: { product: { id: ALPINE.id, name: ALPINE.name } },
      actorId: 'actor-1', threadId: THREAD_ID,
    });
    expect(result).toMatchObject({ code: 'target_clarification_required' });
    expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
  });

  // Concentration/formulation qualifiers: the catalog treats "10% SC" and
  // "20% SC" as different products, so a TOKEN or ALIAS match must not
  // ignore a qualifier the operator actually said. A full catalog-name match
  // is unaffected (it already has to include the qualifiers to match at
  // all) — only tested here at the token/alias sites.
  describe('concentration/formulation qualifiers', () => {
    const TAURUS_10 = { id: 'p-taurus-10', name: 'Taurus 10% SC', active: true };

    test('"Taurus 20% SC" refuses against a "Taurus 10% SC" catalog row (the audit regression case)', async () => {
      setGroundingDb({ products: [TAURUS_10, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'We bought Taurus 20% SC, add 12 oz',
        preview: { product: { id: TAURUS_10.id, name: TAURUS_10.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test('"Taurus 10% SC" grounds — the qualifier matches the catalog row exactly', async () => {
      setGroundingDb({ products: [TAURUS_10, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'We bought Taurus 10% SC, add 12 oz',
        preview: { product: { id: TAURUS_10.id, name: TAURUS_10.name } },
      });
      expect(result).toEqual({ productId: TAURUS_10.id });
    });

    test('a bare "Taurus" with no qualifier at all still grounds', async () => {
      setGroundingDb({ products: [TAURUS_10, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'we bought Taurus, 12 oz',
        preview: { product: { id: TAURUS_10.id, name: TAURUS_10.name } },
      });
      expect(result).toEqual({ productId: TAURUS_10.id });
    });

    test('a bare number with no "%" is never a concentration ("We bought Taurus 78 ounces")', async () => {
      setGroundingDb({ products: [TAURUS_10, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'We bought Taurus 78 ounces',
        preview: { product: { id: TAURUS_10.id, name: TAURUS_10.name } },
      });
      expect(result).toEqual({ productId: TAURUS_10.id });
    });

    test('an ALIAS match followed by a conflicting formulation/concentration also refuses', async () => {
      setGroundingDb({
        products: [TAURUS, ALPINE], // "Taurus SC" — no concentration in the name at all
        aliases: [{ product_id: TAURUS.id, alias_name: 'Taurus Termiticide' }],
      });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'We need Taurus Termiticide 20% SC for the job',
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test('a qualifier conflict found only in a prior turn also refuses a bare follow-up', async () => {
      setGroundingDb({ products: [TAURUS_10, ALPINE] });
      IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
      IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['we bought Taurus 20% SC yesterday']);
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: '1 bottle',
        preview: { product: { id: TAURUS_10.id, name: TAURUS_10.name } },
        actorId: 'actor-1', threadId: THREAD_ID,
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    // A FULL-NAME match is not exempt from the qualifier check — only a
    // qualifier INSIDE the matched span is already accounted for. A
    // qualifier sitting immediately before/after "Taurus SC" itself (before
    // or after the whole matched phrase) still has to agree with the
    // catalog row, checked through the same chokepoint as alias/token
    // matches (qualifierConflict, called uniformly in productsNamedIn).
    describe('qualifier conflicts adjacent to a FULL-NAME match', () => {
      test('"Taurus SC 20%" (qualifier trailing the full-name match) refuses (the audit\'s case)', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Taurus SC 20%, add 12 oz',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('"20% Taurus SC" (qualifier leading the full-name match) also refuses', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: '20% Taurus SC',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('"Taurus SC, add 12 fl oz" grounds — "fl oz" must never read as the FL code', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'Taurus SC, add 12 fl oz',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      test('"Taurus SC 78 ounces" grounds — a bare number is never a concentration', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Taurus SC 78 ounces',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });
    });

    test('a BEFORE-window conflict on a TOKEN match ("SE Taurus") also refuses', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt: 'SE Taurus',
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test.each([
      'Please Taurus SC, add 12 oz',
      'Add some Taurus SC',
      'Add me Taurus SC, 78 oz',
    ])('ordinary words before the name are never read as a formulation code (%s)', async (prompt) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt,
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toEqual({ productId: TAURUS.id });
    });

    test.each([
      'We have Taurus SC on the shelf. We bought Taurus SC 20%, add 12 oz',
      'Taurus SC is low. We got Taurus 20% SC today',
    ])('a conflicting qualifier on a LATER mention still refuses (%s)', async (prompt) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt,
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test.each([
      'We bought Taurus SC: 20%, add 12 oz',
      'We bought Taurus SC (20%), add 12 oz',
      'We bought "Taurus SC" 20%, add 12 oz',
      'We bought 20%: Taurus SC, add 12 oz',
    ])('a qualifier across colons, quotes or parentheses still conflicts (%s)', async (prompt) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt,
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test.each([
      'Add notes for this customer: Request 2 lb of Taurus SC',
      'Text the customer saying we restocked Taurus SC',
      'Save a note with the text Taurus SC is out',
    ])('a product named only inside a note or message body never grounds (%s)', async (prompt) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock',
        prompt,
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    test('a prior turn that names the product only inside a note body never grounds a bare follow-up', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
      IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['Add a note for this customer: Taurus SC was applied today']);
      const result = await resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: '1 bottle',
        preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
      });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });

    // Single-word evidence (a distinctive TOKEN, or a ONE-WORD alias)
    // otherwise grounds on ordinary English — "Dispatch" (product_aliases
    // seeds it for "Dispatch Sprayable Wetting Agent") would match "can you
    // dispatch this inventory adjustment?" with no product in mind at all.
    // The closed-vocabulary residual rule (productsNamedIn) is what actually
    // stops it here: once "Dispatch" is removed, "inventory adjustment(s)"
    // is leftover content outside CLOSED_VOCAB. A full name or a multi-word
    // alias is unaffected (already tested elsewhere above).
    describe('single-word evidence and the closed-vocabulary residual rule', () => {
      test.each([
        'Can you dispatch this order?',
        'Can you dispatch 2 bottles?',
      ])('a lone product word used as a verb names nothing (%s)', async (prompt) => {
        setGroundingDb({ products: [TAURUS, ALPINE, DISPATCH_WORD] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: DISPATCH_WORD.id, name: DISPATCH_WORD.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test.each([
        'can you add dispatch to inventory',
        'We received the dispatch today',
      ])('a lone product word with no quantity or "of" names nothing (%s)', async (prompt) => {
        setGroundingDb({ products: [TAURUS, ALPINE, DISPATCH_WORD] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: DISPATCH_WORD.id, name: DISPATCH_WORD.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test.each([
        'add a jug of dispatch',
        'we bought dispatch, two jugs',
        'we bought Taurus, eleven ounces',
      ])('a lone product word after "of", or after a purchase word with a quantity, names it (%s)', async (prompt) => {
        const target = /taurus/i.test(prompt) ? TAURUS : DISPATCH_WORD;
        setGroundingDb({ products: [TAURUS, ALPINE, DISPATCH_WORD] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: target.id, name: target.name } },
        });
        expect(result).toEqual({ productId: target.id });
      });

      const DISPATCH = { id: 'p-dispatch', name: 'Dispatch Sprayable Wetting Agent', active: true };

      test.each([
        "We just bought a thing of Taurus as to add this to your inventory I think it's 78 ounces",
        'We picked up 12 fluid ounces of Taurus today',
      ])('a real production prompt still grounds via the distinctive "taurus" token (%s)', async (prompt) => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      // Structural fix (replaces the non-converging Codex round-2 prose
      // heuristics): "inventory adjustment(s)" is leftover content once
      // "dispatch" is removed — outside CLOSED_VOCAB — so this refuses
      // regardless of a number sitting nearby.
      test.each([
        'can you dispatch this inventory adjustment?',
        'Can you dispatch 2 inventory adjustments?',
      ])('a one-word alias on ordinary English refuses (%s)', async (prompt) => {
        setGroundingDb({ products: [DISPATCH, ALPINE], aliases: [{ product_id: DISPATCH.id, alias_name: 'Dispatch' }] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt,
          preview: { product: { id: DISPATCH.id, name: DISPATCH.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('the same one-word alias grounds once a stock-context word sits nearby ("add a jug of dispatch")', async () => {
        setGroundingDb({ products: [DISPATCH, ALPINE], aliases: [{ product_id: DISPATCH.id, alias_name: 'Dispatch' }] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'add a jug of dispatch',
          preview: { product: { id: DISPATCH.id, name: DISPATCH.name } },
        });
        expect(result).toEqual({ productId: DISPATCH.id });
      });
    });

    // targetClause splits at ANY colon or quote, so it used to strip a real
    // catalog identity's own punctuation — a seeded alias that literally
    // contains a colon (migration 20260528000041), or a quoted product name.
    // The fallback never uses targetClause; the closed-vocabulary residual
    // rule works over the FULL raw text instead.
    describe('identity punctuation (colons/quotes that are part of the name itself)', () => {
      const DISPATCH = { id: 'p-dispatch', name: 'Dispatch Sprayable Wetting Agent', active: true };

      test('a multi-word alias that itself contains a colon still grounds ("Premium: Dispatch wetting agent")', async () => {
        setGroundingDb({
          products: [DISPATCH, ALPINE],
          aliases: [{ product_id: DISPATCH.id, alias_name: 'Premium: Dispatch wetting agent' }],
        });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Premium: Dispatch wetting agent, two jugs',
          preview: { product: { id: DISPATCH.id, name: DISPATCH.name } },
        });
        expect(result).toEqual({ productId: DISPATCH.id });
      });

      test('a quoted full catalog name still grounds (\'We bought "Taurus SC"\')', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought "Taurus SC"',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });
    });

    // Prior turns resolve ONE AT A TIME, newest first — never concatenated.
    // Concatenating them let a name or qualifier spill across a turn
    // boundary that was never actually adjacent in what the operator said.
    describe('prior turns resolve newest-first, independently', () => {
      test('the NEWEST prior turn wins over an older, different-product turn', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
          'We bought Taurus SC', // newest
          'Could you add we added your purchase in the Alpine WSG can you add that to our inventory stock', // older
        ]);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: '1 bottle',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      test('a turn ending "...Demand" and an older turn beginning "CS..." never combine into a false qualifier', async () => {
        const DEMAND = { id: 'p-demand', name: 'Demand', active: true };
        setGroundingDb({ products: [DEMAND, ALPINE] });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([
          'we bought a jug of Demand', // newest
          'CS is what we need for that job', // older
        ]);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: '1 bottle',
          preview: { product: { id: DEMAND.id, name: DEMAND.name } },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2,
        });
        expect(result).toEqual({ productId: DEMAND.id });
      });
    });

    // A bare STRENGTH number immediately followed by a formulation code is a
    // qualifier too, even with no '%' — "20 WDG" against a "50 WDG" catalog
    // row is exactly as much a mismatch as "20%" against "10%".
    describe('a bare strength number followed by a formulation code is a qualifier', () => {
      const ARMADA_50 = { id: 'p-armada-50', name: 'Armada 50 WDG', active: true };

      test.each([
        ['we bought Barricade 65 WG, 2 bags', { id: 'p-barricade', name: 'Barricade 65WG', active: true }],
        ['we bought Armada 50WDG, 2 lb', { id: 'p-armada-50', name: 'Armada 50 WDG', active: true }],
      ])('a compact or separated strength code agrees with the catalog either way (%s)', async (prompt, product) => {
        setGroundingDb({ products: [product, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: product.id, name: product.name } },
        });
        expect(result).toEqual({ productId: product.id });
      });

      test('"Armada 20 WDG" refuses against an "Armada 50 WDG" catalog row', async () => {
        setGroundingDb({ products: [ARMADA_50, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'we bought Armada 20 WDG, add it',
          preview: { product: { id: ARMADA_50.id, name: ARMADA_50.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('"Armada 50 WDG, 2 lb" grounds — the strength matches and "2 lb" is an ordinary quantity', async () => {
        setGroundingDb({ products: [ARMADA_50, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Armada 50 WDG, 2 lb',
          preview: { product: { id: ARMADA_50.id, name: ARMADA_50.name } },
        });
        expect(result).toEqual({ productId: ARMADA_50.id });
      });
    });

    // Codex round-2 P2: "20 percent" (spoken) is the same concentration
    // qualifier as "20%" — a voice-typed prompt must not skip the check just
    // because the operator said the word instead of the symbol.
    describe('spoken percent is a concentration qualifier too', () => {
      const COPPER = { id: 'p-copper', name: 'Copper Fungicide 27.15%', active: true };

      test('"Copper Fungicide 20 percent" refuses against a "27.15%" catalog row', async () => {
        setGroundingDb({ products: [COPPER, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Copper Fungicide 20 percent',
          preview: { product: { id: COPPER.id, name: COPPER.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('"Copper Fungicide 27.15 percent" grounds — the spoken concentration matches exactly', async () => {
        setGroundingDb({ products: [COPPER, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought Copper Fungicide 27.15 percent',
          preview: { product: { id: COPPER.id, name: COPPER.name } },
        });
        expect(result).toEqual({ productId: COPPER.id });
      });
    });

    // Codex round-11 P2: the seeded alias "K-Flow" maps to "LESCO K-Flow
    // 0-0-25" (server/models/migrations/20260528000007_protocol_canonical_
    // price_mappings.js), but qualifierConflict only knew concentrations and
    // formulation codes, so "K-Flow 0-0-20" still grounded the 0-0-25 row.
    // An N-P-K analysis (three 1-2 digit numbers, optional one decimal,
    // joined by -, –, —, or /) is now an identity qualifier exactly like a
    // concentration: every analysis the operator says must appear,
    // normalized, in the grounded product's own name or a registered alias.
    describe('an N-P-K fertilizer analysis is an identity qualifier too', () => {
      const K_FLOW = { id: 'p-k-flow', name: 'LESCO K-Flow 0-0-25', active: true };
      const K_FLOW_ALIASES = [{ product_id: K_FLOW.id, alias_name: 'K-Flow' }];

      test('"K-Flow 0-0-25" grounds — the analysis matches the catalog name exactly', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought two bottles of K-Flow 0-0-25',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });

      // Codex round-12 P2: a deadline date is not an analysis.
      test.each([
        'We bought two bottles of K-Flow on 9/27/26',
        'We bought two bottles of K-Flow by 10-1-26',
      ])('"%s" grounds — a date word before a real month/day makes it a date', async (prompt) => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });

      test('the finding\'s own order grounds: "Please buy two bottles of Taurus SC by 9/27/26"', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'create_restock_request', prompt: 'Please buy two bottles of Taurus SC by 9/27/26',
          preview: { product: { id: TAURUS.id, name: TAURUS.name } },
        });
        expect(result).toMatchObject({ productId: TAURUS.id });
      });

      // 2026-09-27 pre-push audit: an analysis-only reply read as a bare
      // follow-up and borrowed the earlier product with the other grade.
      test.each([
        ['the current reply is the correction', '0-0-20', ['We received two bottles of K-Flow 0-0-25']],
        ['an intervening correction stops the look-back', 'two bottles', ['0-0-20', 'We received two bottles of K-Flow 0-0-25']],
      ])('an analysis never borrows an earlier product (%s)', async (_label, prompt, earlierTurns) => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(earlierTurns);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name }, movement_type: 'restock' },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('a bare follow-up after the named product still borrows it (control)', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received two bottles of K-Flow 0-0-25']);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'two more',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name }, movement_type: 'restock' },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });

      test('plain "K-Flow" with no analysis at all still grounds', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock',
          prompt: 'We bought two bottles of K-Flow',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });

      test.each([
        'We bought two bottles of K-Flow 0-0-20',
        'We bought two bottles of K-Flow 0/0/20',
        // Not next to the name, and no date word introduces it: still the
        // product's grade.
        'K-Flow, we bought two bottles of the 0-0-20',
        // A date word, but no real month (0): still a grade.
        'We bought two bottles of K-Flow by 0-0-20',
      ])('"%s" refuses — the analysis does not match the catalog row', async (prompt) => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });
    });

    // Codex round-13 P2: qualifierConflict's analysis check compared the
    // text's own analyses against nameAnalyses with `!nameAnalyses.has(...)`
    // — with no analysis anywhere in Taurus SC's identity, nameAnalyses was
    // EMPTY, so `!emptySet.has(x)` was always true and ANY analysis-shaped
    // text (a mixed number, a date, anything) refused it outright. Fixed
    // structurally, two parts: (1) an analysis only matters for a product
    // whose own identity actually names one (nameAnalyses.size > 0); (2) a
    // REAL analysis uses the SAME separator twice (a backreference), so a
    // mixed number like "1-1/2" (two DIFFERENT separators) never reads as
    // one.
    describe('an analysis only matters for a product whose own identity names one', () => {
      const K_FLOW = { id: 'p-k-flow', name: 'LESCO K-Flow 0-0-25', active: true };
      const K_FLOW_ALIASES = [{ product_id: K_FLOW.id, alias_name: 'K-Flow' }];

      // The finding's own sentence: Taurus SC has no analysis in its
      // identity at all, so "1-1/2" (a mixed number, not an analysis under
      // the same-separator-twice rule either) never refuses it.
      test('the finding\'s own order grounds: "We bought Taurus SC, 1-1/2 gallons"', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'We bought Taurus SC, 1-1/2 gallons',
          preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      test('"We bought two bottles of Taurus SC 9-27-26" grounds — Taurus SC has no analysis to conflict with', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'We bought two bottles of Taurus SC 9-27-26',
          preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      // A product that DOES carry an analysis in its identity still refuses
      // a mismatched one — the fix narrows WHEN the check applies, it never
      // weakens the check itself.
      test('"We bought two bottles of K-Flow 0-0-20" still refuses — K-Flow\'s own identity names 0-0-25', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'We bought two bottles of K-Flow 0-0-20',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('"We bought two bottles of K-Flow 0/0/20" still refuses — the "/" separator reads the same repeated-separator analysis', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'We bought two bottles of K-Flow 0/0/20',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name } },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('a mismatched analysis grounds an unrelated product that DOES carry an analysis, "We bought two bottles of K-Flow 0-0-25, 1-1/2 gallons"', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'We bought two bottles of K-Flow 0-0-25, 1-1/2 gallons',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name }, movement_type: 'restock' },
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });

      // "1-1/2" is never read as an analysis (mixed separators), so it's
      // ordinary closed-vocabulary quantity text and remains a bare
      // follow-up after a turn that named the product.
      test('"1-1/2 more gallons" after a K-Flow receipt turn is a bare follow-up', async () => {
        setGroundingDb({ products: [K_FLOW, ALPINE], aliases: K_FLOW_ALIASES });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received two bottles of K-Flow 0-0-25']);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: '1-1/2 more gallons',
          preview: { product: { id: K_FLOW.id, name: K_FLOW.name }, movement_type: 'restock' },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
        });
        expect(result).toEqual({ productId: K_FLOW.id });
      });
    });

    // Codex round-13 P2: a statement about the FUTURE, ability, or
    // obligation ("We will receive...", "We can receive...") is not a write
    // instruction any more than a question is — base-form "receive" read as
    // a completed receipt with no tense check at all, grounding a restock
    // card for a shipment that hasn't arrived yet. Structural fix:
    // isNotAnInstruction gates grounding everywhere isQuestion used to
    // (both the current prompt and every look-back turn).
    describe('a modal or future statement is never a write instruction, exactly like a question', () => {
      test.each([
        'We will receive two bottles of Taurus SC today',
        'We can receive two bottles of Taurus SC',
        "We'll receive two bottles of Taurus SC",
        'We have to receive two bottles of Taurus SC',
      ])('"%s" refuses — a modal/future statement is not an instruction', async (prompt) => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test.each([
        'Can you receive two bottles of Taurus SC',
        'Will you log two bottles of Taurus SC',
        'please receive two bottles of Taurus SC',
        'We received two bottles of Taurus SC',
        'We got two cans of Taurus SC',
        // "to inventory" sits right next to "to <verb>" text elsewhere in
        // real prompts without ever being an infinitive obligation — the
        // INFINITIVE_WRITE_RE lead-in requirement (have/has/had/am/is/are/
        // was/were/got before "to <verb>") is what keeps this grounding.
        'We added two bottles of Taurus SC to inventory',
        // The imperative form goes through the rigid grammar, which used to
        // capture "Taurus SC to inventory" as the product name and fail the
        // lookup; a trailing destination is now stripped first.
        'add two bottles of Taurus SC to inventory',
        'receive two bottles of Taurus SC into our stock',
      ])('"%s" still grounds — a request, a completed receipt, and "cans" as a container unit are not modal statements', async (prompt) => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt,
          preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
        });
        expect(result).toEqual({ productId: TAURUS.id });
      });

      test('a modal turn in the look-back stops it, exactly like a question', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.threadsEnabled.mockReturnValueOnce(true);
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We will receive two bottles of Taurus SC today']);
        const result = await resolveInventoryWriteTarget({
          toolName: 'adjust_stock', prompt: 'Yes',
          preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' },
          actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 5,
        });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });
    });
  });

  // Short product names stay out of scope (owner direction pending): the
  // prompts Codex raised against earlier resolvers are still refused, as on
  // main.
  describe('short or unknown product phrases are still refused, as on main', () => {
    const GUARD = { id: 'p-guard', name: 'Synthetic Guard CS', active: true };
    const OTHER = { id: 'p-other', name: 'Synthetic Other WSG', active: true };
    const restock = product => ({ product: { id: product.id, name: product.name }, movement_type: 'restock' });
    test.each([
      'Add 2 gallons of the Guard to inventory',
      'Add 2 gallons of Unlisted Guard Chemical to inventory',
      'Add 2 gallons of Unlisted Chemical to inventory',
      'request 2 gallons of the Guard',
      'Yes',
      'Actually use the other one',
    ])('"%s" is refused', async (prompt) => {
      setGroundingDb({ products: [GUARD, OTHER] });
      const result = await resolveInventoryWriteTarget({ toolName: 'adjust_stock', prompt, preview: restock(GUARD) });
      expect(result).toMatchObject({ code: 'target_clarification_required' });
    });
  });

  // ─── "close, already counted" names its request (owner 2026-11-27) ──────
  describe('close_counted names the request it closes', () => {
    const REQ = '20000000-0000-4000-8000-000000000002';
    const CLOSE_PREVIEW = { product: { id: TAURUS.id, name: TAURUS.name }, request: { id: REQ }, action: 'close_counted' };
    const close = (prompt, over = {}) => resolveStockWriteTarget({
      toolName: 'update_restock_request', prompt, preview: CLOSE_PREVIEW, actorId: 'actor-1',
      pageData: { route: '/admin/inventory', search: '?tab=restock', requestId: REQ }, ...over,
    });
    const ASK = { error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' };

    test.each([
      'close this restock request as already counted',
      'Close this request, already counted',
      'close it, the invoice added it',
      'mark this request already counted',
      'Please close this request as counted.',
      'the invoice already added it, close this request',
      `close request ${REQ} as already counted`,
    ])('"%s" targets the viewed request', async (prompt) => {
      expect(await close(prompt)).toEqual({ productId: TAURUS.id, requestId: REQ });
    });

    test.each([
      'close this request',
      'close it',
      'cancel this request',
      'close this restock request as already counted and receive it',
    ])('"%s" does not ground the close', async (prompt) => {
      expect(await close(prompt)).toEqual(ASK);
    });

    test('a page-relative phrase asks unless the Restock tab is open on that request', async () => {
      for (const pageData of [
        { route: '/admin/inventory', requestId: REQ },
        { route: '/admin/inventory', search: '?tab=products', requestId: REQ },
        { route: '/admin/inventory', search: '?tab=restock' },
        {},
      ]) {
        expect(await close('close this request as already counted', { pageData })).toEqual(ASK);
      }
      expect(await close('close this request as already counted', { pageData: { route: '/admin/inventory', search: `?tab=restock&requestId=${REQ}` } })).toEqual({ productId: TAURUS.id, requestId: REQ });
      // A request id typed in the words needs no page.
      expect(await close(`close request ${REQ} as already counted`, { pageData: {} })).toEqual({ productId: TAURUS.id, requestId: REQ });
    });

    test('another request id, or a page reference away from the Restock tab, asks', async () => {
      expect(await close('close this request as already counted', { pageData: { route: '/admin/inventory', requestId: '20000000-0000-4000-8000-0000000000ff' } })).toEqual(ASK);
      expect(await close('close this request as already counted', { pageData: { route: '/admin/customers', requestId: REQ } })).toEqual(ASK);
    });
  });

  // ─── a named product is a receipt target (W10) ─────────────────────────
  describe('a receipt that names the product', () => {
    const queue = require('../services/inventory-restock-queue');
    const RECEIVE_PREVIEW = { product: { id: TAURUS.id, name: TAURUS.name }, request: { id: 'req-taurus' }, action: 'receive' };
    const activeRequests = (...ids) => jest.spyOn(queue, 'listRestockRequests').mockResolvedValue({ requests: ids.map((id) => ({ id })) });
    afterEach(() => jest.restoreAllMocks());
    const receive = (prompt, over = {}) => resolveInventoryWriteTarget({
      toolName: 'update_restock_request', prompt, preview: RECEIVE_PREVIEW, actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2, ...over,
    });
    const ASK = { error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' };

    test.each([
      'We received 2 gallons of Taurus SC.',
      'Two gallons of Taurus SC came in today.',
      'Taurus SC, 2 gallons, arrived this morning.',
      'We just received 2 gallons of Taurus SC, show me what we have now.',
    ])('"%s" targets the one open request of the named product', async (prompt) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive(prompt)).toEqual({ productId: TAURUS.id, requestId: 'req-taurus' });
      expect(queue.listRestockRequests).toHaveBeenCalledWith(expect.objectContaining({ productId: TAURUS.id, status: 'active' }));
    });

    test('a product with two active requests asks which request (never guesses)', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus', 'req-other');
      expect(await receive('We received 2 gallons of Taurus SC.')).toEqual(ASK);
    });

    test('an open request that is not the one the preview acts on asks', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-other');
      expect(await receive('We received 2 gallons of Taurus SC.')).toEqual(ASK);
    });

    test('naming a different product than the request belongs to is a relationship mismatch', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive('We received 2 gallons of Alpine WSG.')).toMatchObject({ code: 'target_relationship_mismatch' });
    });

    test('a question, a modal statement, an order and an unnamed product never ground a receipt', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      for (const prompt of ['Did we receive 2 gallons of Taurus SC?', 'We will receive 2 gallons of Taurus SC.', 'Order 2 gallons of Taurus SC.', 'We received 2 gallons.', 'Show me what we have now.']) {
        expect(await receive(prompt)).toEqual(ASK);
      }
    });

    // The read tail is a closed grammar of read-only asks. Free text after "show/tell me" is never discarded: the prompt
    // stays whole, its leftover words fail the closed-vocabulary rule, and the bar asks.
    test('the audit sentence (a prohibition after "tell me") never grounds a receipt', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive('We received 2 gallons of Taurus SC, tell me the balance but do not record this again')).toEqual(ASK);
    });

    test.each([
      ['a negation', 'tell me the balance but do not record this'],
      ['a contraction', "show me what we have, don't record it"],
      ['never', 'tell me the balance and never record it'],
      ['no more', 'show me what we have, no more'],
      ['cancel', 'show me what we have and cancel the receipt'],
      ['undo', 'tell me the balance then undo it'],
      ['stop', 'show me what we have, stop'],
      ['instead', 'show me what we have instead'],
      ['except', 'show me everything except Taurus SC'],
      ['but', 'show me what we have but wait'],
      ['again', 'show me what we have now again'],
      ['an unrecognised read ask', 'show me the price of Taurus SC'],
      ['a second instruction', 'show me what we have now and order more'],
    ])('a tail with %s is not a read tail, so nothing is stripped and the bar asks', async (_label, tail) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive(`We received 2 gallons of Taurus SC, ${tail}`)).toEqual(ASK);
      const adjust = await resolveInventoryWriteTarget({ toolName: 'adjust_stock', prompt: `We received 2 gallons of Taurus SC, ${tail}`, preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' } });
      expect(adjust).toMatchObject({ code: 'target_clarification_required' });
    });

    test.each([
      'show me what we have now', 'Show me what we have.', 'tell me what we have left', 'and show me what we have on hand',
      'then please tell me the new on-hand', 'show me the new total', 'tell me the balance', 'show me how much we have now',
    ])('the read-only ask ", %s" is a read tail and the receipt still grounds', async (tail) => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive(`We received 2 gallons of Taurus SC, ${tail}`)).toEqual({ productId: TAURUS.id, requestId: 'req-taurus' });
    });

    test('a prohibition BEFORE a valid read tail still asks (the receipt words are validated, not dropped)', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      for (const prompt of ['Do not record 2 gallons of Taurus SC, show me what we have now', 'We received 2 gallons of Taurus SC but do not record it, show me what we have now']) {
        expect(await receive(prompt)).toEqual(ASK);
      }
    });

    test('words the vocabulary does not cover next to the name still ask', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      expect(await receive('We received 2 gallons of Taurus SC but the lid was cracked.')).toEqual(ASK);
    });

    test('only a receive preview grounds on receipt words (cancel and mark_ordered keep asking)', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      activeRequests('req-taurus');
      for (const action of ['cancel', 'mark_ordered']) {
        expect(await receive('We received 2 gallons of Taurus SC.', { preview: { ...RECEIVE_PREVIEW, action } })).toEqual(ASK);
      }
    });

    test('adjust_stock takes the product from an order clause when a receipt clause records it', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const prompt = 'Reorder four more jugs of Taurus SC from the vendor and record the three that just came in.';
      const result = await resolveInventoryWriteTarget({ toolName: 'adjust_stock', prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' } });
      expect(result).toEqual({ productId: TAURUS.id });
    });

    test('the order-plus-receipt wording never grounds a different product, a second product or content it cannot read', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const adjust = (prompt, id = TAURUS.id) => resolveInventoryWriteTarget({ toolName: 'adjust_stock', prompt, preview: { product: { id, name: 'x' }, movement_type: 'restock' } });
      expect(await adjust('Reorder four more jugs of Taurus SC from the vendor and record the three that just came in.', ALPINE.id)).toMatchObject({ code: 'target_relationship_mismatch' });
      expect(await adjust('Reorder four more jugs of Taurus SC and Alpine WSG and record the three that just came in.')).toMatchObject({ code: 'target_clarification_required' });
      expect(await adjust('Reorder four more jugs of Taurus SC and record the three that were damaged.')).toMatchObject({ code: 'target_clarification_required' });
    });

    test('free text in the order-plus-receipt wording is validated, never dropped', async () => {
      setGroundingDb({ products: [TAURUS, ALPINE] });
      const adjust = (prompt) => resolveInventoryWriteTarget({ toolName: 'adjust_stock', prompt, preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' } });
      for (const prompt of [
        'Reorder four more jugs of Taurus SC from the vendor, not the supplier and record the three that just came in.',
        'Reorder four more jugs of Taurus SC from the vendor and record the three that just came in but do not add them.',
        "Reorder four more jugs of Taurus SC from the vendor and record the three that just came in, don't record them again.",
        'Reorder four more jugs of Taurus SC from the vendor and record the three that just came in again.',
      ]) {
        expect(await adjust(prompt)).toMatchObject({ code: 'target_clarification_required' });
      }
    });

    describe('a stated correction of the amount just recorded', () => {
      const CORRECTION = 'that was 2 gallons, not 2 quarts';
      const correct = (over = {}) => resolveInventoryWriteTarget({
        toolName: 'adjust_stock', prompt: CORRECTION, preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'correction' },
        actorId: 'actor-1', threadId: THREAD_ID, threadSeq: 2, ...over,
      });

      test('takes the product from the receipt an earlier operator turn described', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received 2 quarts of Taurus SC.']);
        expect(await correct()).toEqual({ productId: TAURUS.id });
        expect(IbThreadsMock.recentOperatorTurns).toHaveBeenCalledWith('actor-1', THREAD_ID, expect.objectContaining({ maxSeq: 2 }));
      });

      test('reads an earlier receipt that ended in a closed read tail (Codex #6923 r1 P2)', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received 2 quarts of Taurus SC, show me what we have now.']);
        expect(await correct()).toEqual({ productId: TAURUS.id });
        // Words outside the closed tail still stop the look-back.
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received 2 quarts of Taurus SC, tell me the balance but do not record this again']);
        expect(await correct()).toMatchObject({ code: 'target_clarification_required' });
      });

      test('needs the earlier turn to be a receipt, an instruction, and the same product', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        for (const turn of ['Order 2 quarts of Taurus SC.', 'Did we receive 2 quarts of Taurus SC?', 'We received 2 quarts of Alpine WSG.']) {
          IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce([turn]);
          expect(await correct()).toMatchObject({ code: expect.stringMatching(/^target_/) });
        }
      });

      test('reads no earlier turn without the tab\'s own thread position', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received 2 quarts of Taurus SC.']);
        expect(await correct({ threadSeq: null })).toMatchObject({ code: 'target_clarification_required' });
        expect(IbThreadsMock.recentOperatorTurns).not.toHaveBeenCalled();
      });

      test('is only a correction for a correction movement; a restock never borrows the product from it', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.recentOperatorTurns.mockResolvedValueOnce(['We received 2 quarts of Taurus SC.']);
        const result = await correct({ preview: { product: { id: TAURUS.id, name: TAURUS.name }, movement_type: 'restock' } });
        expect(result).toMatchObject({ code: 'target_clarification_required' });
      });

      test('other wording about amounts is not a correction', async () => {
        setGroundingDb({ products: [TAURUS, ALPINE] });
        IbThreadsMock.recentOperatorTurns.mockResolvedValue(['We received 2 quarts of Taurus SC.']);
        for (const prompt of ['that was 2 gallons, not 2 quarts of Alpine WSG', 'make it 2 gallons', 'that was 2 gallons, not 2 quarts, and order more', 'that was 2 gallons, not 2 quarts, but do not record it', 'that was 2 gallons, not 2 quarts again']) {
          expect(await correct({ prompt })).toMatchObject({ code: 'target_clarification_required' });
        }
      });
    });
  });
});
