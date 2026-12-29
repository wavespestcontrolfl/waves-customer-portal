// The duplicate-product merge on real PostgreSQL, one rolled-back transaction per test: a proven pair merges and leaves the
// Inventory list and its counts, and every doubt leaves the pair as it was. Catalog names are real; every value is synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireTechOrAdmin: jest.fn(), requireAdmin: jest.fn(),
}));
const migration = require('../models/migrations/20261226010000_merge_duplicate_products');

const priceFollowUp = require('../models/migrations/20261226011000_keep_duplicates_with_the_only_usable_price');

const KEEP = 'Heritage TL';
const DUPLICATE = 'Heritage TL Fungicide';

postgres('merge duplicate products (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(target.hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'info').mockImplementation(() => {});
    trx = await database.transaction();
    mockConnection = trx;
    await trx('products_catalog').whereIn('name', [KEEP, DUPLICATE]).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (fields) => (await trx('products_catalog').insert({
    category: 'fungicide', epa_reg_number: '100-1191', active_ingredient: 'Azoxystrobin', ...fields,
  }).returning('*'))[0];
  const pair = async (keepFields = {}, duplicateFields = {}) => ({
    keep: await add({ name: KEEP, active: true, ...keepFields }),
    duplicate: await add({ name: DUPLICATE, active: false, ...duplicateFields }),
  });
  const mergedInto = async (row) => (await trx('products_catalog').where({ id: row.id }).first()).merged_into_id;
  const auditOf = async (row) => (await trx('audit_log').where({ resource_id: String(row.id) }).orderBy('created_at', 'desc').first());
  const priceFor = async (product, vendorName, price = 600, fields = {}) => {
    const vendor = await trx('vendors').where({ name: vendorName }).first()
      || (await trx('vendors').insert({ name: vendorName, active: true }).returning('*'))[0];
    await trx('vendor_pricing').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity: '1 gal', approval_status: 'approved', ...fields });
  };
  async function get(path, query = {}, techRole = 'admin') {
    const router = require('../routes/admin-inventory');
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.get);
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await layer.route.stack.at(-1).handle({ params: {}, query, body: {}, techRole }, res, next);
    if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
    return res.json.mock.calls[0][0];
  }

  test('a proven pair merges, the duplicate leaves the list and the counts, and running again changes nothing', async () => {
    const { keep, duplicate } = await pair();
    const before = (await get('/stats')).products.total;
    await migration.up(trx);
    await priceFollowUp.up(trx);
    expect(await mergedInto(duplicate)).toBe(keep.id);
    expect(await mergedInto(keep)).toBeNull();
    const listed = await get('/', { search: 'Heritage TL', limit: 200 });
    expect(listed.products.map((p) => p.id)).toEqual([keep.id]);
    expect(listed.total).toBe(1);
    // Switched off with no stock, the duplicate was not counted before the merge either (owner 2026-12-29).
    expect((await get('/stats')).products.total).toBe(before);
    const audits = () => trx('audit_log').where({ resource_id: String(duplicate.id) }).count('* as n').first();
    const first = await audits();
    await migration.up(trx);
    expect(await audits()).toEqual(first);
  });

  test('a duplicate with no EPA number merges on its ingredient', async () => {
    const { keep, duplicate } = await pair({}, { epa_reg_number: null });
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBe(keep.id);
  });

  test.each([
    ['another EPA number', {}, { epa_reg_number: '100-1192' }, /EPA number 100-1192/],
    ['no EPA number and another ingredient', {}, { epa_reg_number: null, active_ingredient: 'Propiconazole' }, /does not name azoxystrobin/],
    ['stock on the duplicate', {}, { inventory_on_hand: 320, inventory_unit: 'fl_oz' }, /stock on the duplicate: 320 fl_oz/],
    ['a duplicate still switched on', {}, { active: true }, /still active/],
    ['a kept product switched off', { active: false }, {}, /kept product is inactive/],
  ])('%s leaves the pair alone and says why', async (_label, keepFields, duplicateFields, reason) => {
    const { duplicate } = await pair(keepFields, duplicateFields);
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    expect(JSON.stringify((await auditOf(duplicate)).metadata)).toMatch(reason);
  });

  test('two rows of one name, or a missing kept product, merge nothing', async () => {
    const { duplicate } = await pair();
    const twin = await add({ name: DUPLICATE.toUpperCase(), active: false });
    await migration.up(trx);
    expect([await mergedInto(duplicate), await mergedInto(twin)]).toEqual([null, null]);
    await trx('products_catalog').whereIn('id', [twin.id]).del();
    await trx('products_catalog').where({ name: KEEP }).update({ name: 'renamed' });
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
  });

  test('a vendor price only the duplicate has holds the pair until the kept product has that vendor too', async () => {
    const { keep, duplicate } = await pair();
    await priceFor(duplicate, 'Synthetic Turf Supply');
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    await priceFor(keep, 'Synthetic Turf Supply', 570);
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBe(keep.id);
  });

  test.each([
    ['expired', { expires_at: new Date('2026-01-01T12:00:00Z') }],
    ['rejected', { approval_status: 'rejected' }],
  ])('a duplicate with the only usable price stays listed when the kept price is %s', async (_label, keptPrice) => {
    const { keep, duplicate } = await pair();
    await priceFor(duplicate, 'Synthetic Turf Supply');
    await priceFor(keep, 'Synthetic Turf Supply', 570, keptPrice);
    await migration.up(trx);
    await priceFollowUp.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    const audits = await trx('audit_log').where({ resource_id: String(duplicate.id) });
    expect(audits.map((row) => row.metadata.problems)).toContainEqual(['the only usable price from a vendor']);
  });

  test('two usable prices from the same vendor stay merged', async () => {
    const { keep, duplicate } = await pair();
    await priceFor(duplicate, 'Synthetic Turf Supply');
    await priceFor(keep, 'Synthetic Turf Supply', 570);
    await migration.up(trx);
    await priceFollowUp.up(trx);
    expect(await mergedInto(duplicate)).toBe(keep.id);
  });

  test.each(['admin', 'technician'])('the merged name still finds the kept product for %s', async (role) => {
    const { keep } = await pair({ tech_selectable: true });
    await migration.up(trx);
    const found = await get('/', { search: 'heritage fungicide tl', limit: 200 }, role);
    expect(found.products.map((p) => p.id)).toContain(keep.id);
    await trx('products_catalog').where({ id: keep.id }).update({ category: 'other' });
    expect((await get('/', { search: DUPLICATE, limit: 200 }, role)).products.map((p) => p.id)).toEqual([keep.id]);
  });

  test.each([
    ['an open order', 'product_restock_requests', { status: 'open' }],
    ['a service that uses it', 'service_product_usage', { service_type: 'Synthetic service', usage_amount: 1, usage_unit: 'oz' }],
  ])('%s on the duplicate holds the pair', async (reason, table, fields) => {
    const { duplicate } = await pair();
    await trx(table).insert({ product_id: duplicate.id, ...fields });
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    expect((await auditOf(duplicate)).metadata.problems).toEqual([reason]);
  });

  test('down() puts merged rows back in the list', async () => {
    const { duplicate } = await pair();
    await migration.up(trx);
    await migration.down(trx);
    expect(await trx.schema.hasColumn('products_catalog', 'merged_into_id')).toBe(false);
    expect(await trx('products_catalog').where({ id: duplicate.id }).first('active')).toEqual({ active: false });
  });
});
