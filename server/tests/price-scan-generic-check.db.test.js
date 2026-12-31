// Is a generic cheaper than its brand? Through PostgreSQL with the real price list rules and ranking. Synthetic rows only.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const { checkGenerics, genericsToScan, strengthsOf } = require('../services/price-scan/generic-check');
const mockFind = jest.fn(async () => []);
jest.mock('../services/price-scan/new-products', () => ({ ...jest.requireActual('../services/price-scan/new-products'), findNewProducts: (...args) => mockFind(...args) }));
const migrations = ['20261224070000_approved_product_generics', '20261224090000_approved_generics_buy_ok', '20261224093000_approved_generics_own_product', '20261228100000_generic_off_for_price']
  .map((name) => require(`../models/migrations/${name}`));

const TABLES = ['products_catalog', 'product_aliases', 'vendors', 'vendor_pricing', 'price_snapshots', 'siteone_price_readings'];

test('a strength is read with its active, in either order; one that states none has no strength', () => {
  expect(strengthsOf('18.4% Chlorantraniliprole')).toEqual([{ name: 'chlorantraniliprole', pct: 18.4 }]);
  expect(strengthsOf('Propiconazole 9.54% + Azoxystrobin 5.73%').map(({ name }) => name)).toEqual(['azoxystrobin', 'propiconazole']);
  expect(strengthsOf('Imidacloprid')).toBeNull();
  expect(strengthsOf(null)).toBeNull();
});

describeDb('approved generics against their brand', () => {
  const schema = `generic_check_${randomUUID().replace(/-/g, '')}`;
  const now = new Date('2026-12-28T15:00:00Z');
  const ids = Object.fromEntries(['brand', 'generic', 'rival', 'store', 'closed'].map((key) => [key, randomUUID()]));
  let knex;

  const price = (productId, amount, extra = {}) => knex('vendor_pricing').insert({
    product_id: productId, vendor_id: ids.store, price: amount, price_amount: amount, quantity: '32 oz', shipping_cost: 0, landed_cost: amount,
    approval_status: 'approved', is_active: true, last_checked_at: new Date('2026-12-20T12:00:00Z'), ...extra,
  });
  const pairIs = (values) => knex('approved_product_generics').update(values);
  const check = async (spend = []) => checkGenerics({ conn: knex, now, items: spend.map(([productId, yearlySpend, extra]) => ({ productId, yearlySpend, lastOfBrand: extra || null })) });
  const verdict = async () => (await check()).pairs.map((pair) => pair.verdict);

  beforeEach(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    for (const migration of migrations) await migration.up(knex);
    await knex('approved_product_generics').del();
    await knex('vendors').insert([{ id: ids.store, name: 'Synthetic Store' }, { id: ids.closed, name: 'Closed Store', active: false }]);
    const product = { category: 'insecticide', container_size: '32 fl oz', unit_size_oz: 32, active: true };
    await knex('products_catalog').insert([
      { ...product, id: ids.brand, name: 'Zorvex SC', active_ingredient: 'Zorvexin 9.1%' }, { ...product, id: ids.generic, name: 'Quillmark SC', active_ingredient: '9.1% Zorvexin' },
      { ...product, id: ids.rival, name: 'Brindle Concentrate', active_ingredient: 'Zorvexin 9.2%' },
    ]);
    await knex('approved_product_generics').insert({ product_name: 'Zorvex SC', product_id: ids.brand, generic_name: 'Quillmark SC', generic_product_id: ids.generic, approved_on: '2026-12-02' });
    await price(ids.brand, 100, { vendor_product_url: 'https://store.example/zorvex-sc' });
  }, 60000);
  afterEach(async () => {
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('a new product is compared with the best price we may buy at, not with a generic we may only ask to match', async () => {
    await price(ids.generic, 32);
    const best = async () => { await check(); return mockFind.mock.calls.at(-1)[1].priceOf(ids.brand)?.rate; };
    await pairIs({ buy_ok: true });
    expect(await best()).toBe(1);
    await pairIs({ buy_ok: false });
    expect(await best()).toBe(3.125);
  });

  test('cheaper and not cheaper are decided per ounce, not per jug', async () => {
    await price(ids.generic, 150, { quantity: '64 oz' });
    expect((await check([[ids.brand, 500]])).pairs).toMatchObject([{ brand: 'Zorvex SC', generic: 'Quillmark SC', verdict: 'cheaper', lessPct: 0.25, on: true, bought: true, genericPrice: { delivered: 150, pack: '64 oz', store: 'Synthetic Store' } }]);
    await knex('vendor_pricing').where({ product_id: ids.generic }).update({ quantity: '16 oz' });
    expect(await verdict()).toEqual(['not_cheaper']);
    await knex('vendor_pricing').where({ product_id: ids.generic }).update({ quantity: '32 oz', price: 100, price_amount: 100, landed_cost: 100 });
    expect(await verdict()).toEqual(['not_cheaper']); // the same price is not cheaper
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ price: 108, price_amount: 108, landed_cost: 108 });
    await knex('vendor_pricing').where({ product_id: ids.generic }).update({ price: 99, price_amount: 99, shipping_cost: 9, landed_cost: 108 });
    expect(await verdict()).toEqual(['not_cheaper']); // nor with its delivery added
  });

  test.each([
    ['the generic is only priced at a store we stopped using', (row) => price(row.generic, 10, { vendor_id: row.closed })],
    ['the generic price is older than 90 days', (row) => price(row.generic, 10, { last_checked_at: new Date('2026-09-01T12:00:00Z') })],
    ['the brand row holds the generic listing', async (row) => {
      await price(row.generic, 10);
      await knex('vendor_pricing').where({ product_id: row.brand }).update({ vendor_product_url: 'https://store.example/quillmark-sc' });
    }],
    ['the brand price does not say which of the two it is', async (row) => {
      await price(row.generic, 10);
      await pairIs({ buy_ok: true });
      await knex('vendor_pricing').where({ product_id: row.brand }).update({ vendor_product_url: null });
    }],
  ])('no proof, no yes: %s', async (_name, arrange) => {
    await arrange(ids);
    expect(await verdict()).toEqual(['no_price']);
  });

  test('a recent invoice that names the brand proves its price when no store listing does; an old one or another product does not', async () => {
    await price(ids.generic, 80);
    await knex('vendor_pricing').where({ product_id: ids.brand }).del();
    const paid = async (extra) => (await check([[ids.brand, 500, { title: 'ZORVEX SC 32 fl oz. Bottle', uom: 'EA', ounces: 32, price: 96, on: '2026-12-20', ...extra }]])).pairs[0];
    expect(await paid({})).toMatchObject({ verdict: 'cheaper', brandPrice: { delivered: 96, store: 'SiteOne', checkedOn: '2026-12-20' } });
    expect((await paid({ on: '2026-08-01' })).verdict).toBe('no_price');
    expect((await paid({ title: 'SOMETHING ELSE 32 fl oz. Bottle' })).verdict).toBe('no_price');
  });

  test('a pound is not compared with a pint, and a store that is called like the brand proves nothing', async () => {
    await price(ids.generic, 80, { quantity: '2 lb' });
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ quantity: '1 qt' });
    expect((await check()).pairs).toMatchObject([{ verdict: 'no_price', cheaperOffers: [] }]);
    const second = randomUUID();
    await knex('vendors').insert({ id: second, name: 'Second Store' });
    await price(ids.generic, 90, { quantity: '32 floz', vendor_id: second }); // the one that can be compared decides, not the cheapest
    expect((await check()).pairs).toMatchObject([{ verdict: 'cheaper', genericPrice: { delivered: 90 }, cheaperOffers: [{ delivered: 90 }] }]);
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ vendor_product_url: 'https://zorvex.example/item/12' });
    expect(await verdict()).toEqual(['no_price']);
  });

  test('a pair switched off for its price is still asked about, also with its product off; one off for its label and a renamed product are not', async () => {
    await price(ids.generic, 80);
    await knex('products_catalog').where({ id: ids.generic }).update({ active: false });
    await pairIs({ active: false, off_for_price: true });
    expect((await check()).pairs).toMatchObject([{ verdict: 'cheaper', on: false }]);
    await pairIs({ generic_product_id: null }); // known by its name alone
    expect((await check()).pairs).toMatchObject([{ verdict: 'cheaper', genericId: ids.generic }]);
    await pairIs({ off_for_price: false });
    expect(await verdict()).toEqual([]);
    await pairIs({ active: true, former_name: true });
    expect(await verdict()).toEqual([]);
  });

  test('what we bought and has no generic gets the same actives at the same strength that cost less, as a name to approve only', async () => {
    const products = await knex('products_catalog').select('*').orderBy('id');
    await price(ids.rival, 90, { vendor_product_url: 'https://store.example/brindle' });
    await pairIs({ active: false }); // off for its label: not a possible one either
    expect((await check([[ids.brand, 500]])).possible).toEqual([]);
    await knex('approved_product_generics').del();
    const { possible } = await check([[ids.brand, 500]]);
    expect(possible).toMatchObject([{ product: 'Zorvex SC', possible: 'Brindle Concentrate', price: { delivered: 100 }, possiblePrice: { delivered: 90 } }]);
    expect((await check()).possible).toEqual([]); // never bought
    expect(await knex('approved_product_generics').select('*')).toEqual([]);
    expect(await knex('products_catalog').select('*').orderBy('id')).toEqual(products);
    await knex('products_catalog').where({ id: ids.rival }).update({ container_size: '2 lb' }); // a powder's ounces are not a liquid's
    expect((await check([[ids.brand, 500]])).possible).toEqual([]);
  });

  test('the stores are asked for the generics of the brands we bought', async () => {
    const wanted = async (spend) => (await genericsToScan(knex, new Map(spend))).map((product) => product.name);
    expect(await wanted([[ids.brand, 500]])).toEqual(['Quillmark SC']);
    expect(await wanted([[ids.rival, 500]])).toEqual([]);
  });
});
