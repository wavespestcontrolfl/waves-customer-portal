// The SpeedZone and Trelona merge on real PostgreSQL, one rolled-back transaction per test. Catalog names are real; values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const migration = require('../models/migrations/20261226040000_merge_speedzone_and_trelona');

const SPEEDZONE = ['SpeedZone Southern', 'SpeedZone Southern EW'];
const TRELONA = ['Trelona ATBS Bait Station', 'Trelona ATBS Annual Bait Station'];

postgres('merge SpeedZone and Trelona duplicates (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'info').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').whereIn('name', [...SPEEDZONE, ...TRELONA]).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (name, active, fields = {}) => (await trx('products_catalog').insert({ name, active, category: 'synthetic', ...fields }).returning('*'))[0];
  const read = (table, row) => trx(table).where({ id: row.id }).first();
  const auditOf = async (row) => (await trx('audit_log').where({ resource_id: String(row.id) }).first()).metadata;

  describe('SpeedZone', () => {
    let keep;
    let duplicate;
    let window;
    beforeEach(async () => {
      keep = await add(SPEEDZONE[0], true, { epa_reg_number: '2217-1031' });
      duplicate = await add(SPEEDZONE[1], false, { epa_reg_number: '2217-1031' });
      window = await trx('lawn_protocol_windows').first();
    });
    const list = async (product, name) => (await trx('lawn_protocol_products').insert({
      lawn_protocol_window_id: window.id, product_id: product.id, product_name: name, role: 'spot', rate_per_1000: 1.5, rate_unit: 'fl_oz',
    }).returning('*'))[0];

    test('its lawn protocol rows take the kept product with their rate, and the pair merges', async () => {
      const plain = await list(duplicate, SPEEDZONE[1]);
      const labelled = await list(duplicate, 'SpeedZone Southern spot');
      await migration.up(trx);
      expect(await read('lawn_protocol_products', plain)).toMatchObject({ product_id: keep.id, product_name: SPEEDZONE[0], rate_per_1000: '1.5000', role: 'spot' });
      expect(await read('lawn_protocol_products', labelled)).toMatchObject({ product_id: keep.id, product_name: 'SpeedZone Southern spot' });
      expect((await read('products_catalog', duplicate)).merged_into_id).toBe(keep.id);
      expect(await trx('lawn_protocol_audit_log').where({ entity_id: plain.id }).first())
        .toMatchObject({ lawn_protocol_id: window.lawn_protocol_id, before_snapshot: { product_id: duplicate.id, product_name: SPEEDZONE[1] } });
    });

    test.each([
      ['a lawn visit already lists the kept product', () => list(keep, SPEEDZONE[0])],
      ['an open order', () => trx('product_restock_requests').insert({ product_id: duplicate.id, status: 'open' })],
    ])('nothing moves when %s', async (reason, arrange) => {
      const row = await list(duplicate, SPEEDZONE[1]);
      await arrange();
      await migration.up(trx);
      expect((await read('lawn_protocol_products', row)).product_id).toBe(duplicate.id);
      expect((await read('products_catalog', duplicate)).merged_into_id).toBeNull();
      expect((await auditOf(duplicate)).problems).toEqual([reason]);
    });
  });

  describe('Trelona', () => {
    let keep;
    let duplicate;
    beforeEach(async () => {
      const fields = { epa_reg_number: '499-557', container_size: '1 station', inventory_unit: 'each' };
      keep = await add(TRELONA[0], true, fields);
      duplicate = await add(TRELONA[1], false, fields);
      await price(keep, 'Synthetic Kept Supply', 24);
      await require('../routes/admin-inventory').recalcBestPrice(keep.id, trx);
    });
    const price = async (product, vendorName, amount, fields = {}) => {
      const vendor = await trx('vendors').where({ name: vendorName }).first()
        || (await trx('vendors').insert({ name: vendorName, active: true }).returning('*'))[0];
      return (await trx('vendor_pricing').insert({
        product_id: product.id, vendor_id: vendor.id, price: amount, price_amount: amount, quantity: '1 station', unit: 'each', approval_status: 'approved', ...fields,
      }).returning('*'))[0];
    };

    test('a price that leaves the station cost alone moves over, and the pair merges', async () => {
      const row = await price(duplicate, 'Synthetic Other Supply', 30);
      await migration.up(trx);
      expect((await read('vendor_pricing', row)).product_id).toBe(keep.id);
      expect((await read('products_catalog', duplicate)).merged_into_id).toBe(keep.id);
      expect(await read('products_catalog', keep)).toMatchObject({ best_price: '24.00', best_vendor: 'Synthetic Kept Supply' });
      expect((await auditOf(duplicate)).moved.vendorPrices).toEqual([row.id]);
    });

    test('a cheaper price would change termite quotes, so nothing moves and the reason names both costs', async () => {
      const row = await price(duplicate, 'Synthetic Other Supply', 20);
      await migration.up(trx);
      expect((await read('vendor_pricing', row)).product_id).toBe(duplicate.id);
      expect((await read('products_catalog', duplicate)).merged_into_id).toBeNull();
      expect(await read('products_catalog', keep)).toMatchObject({ best_price: '24.00', best_vendor: 'Synthetic Kept Supply' });
      expect((await auditOf(duplicate)).problems[0]).toMatch(/would change the kept product's cost: best_price 24\.00 to 20\.00/);
    });

    test('a usable price stays when the kept product has an old row from the same vendor', async () => {
      await price(keep, 'Synthetic Other Supply', 30, { is_active: false });
      const row = await price(duplicate, 'Synthetic Other Supply', 30);
      await migration.up(trx);
      expect((await read('vendor_pricing', row)).product_id).toBe(duplicate.id);
      expect((await auditOf(duplicate)).problems).toEqual(['a vendor price the kept product does not have']);
    });
  });
});
