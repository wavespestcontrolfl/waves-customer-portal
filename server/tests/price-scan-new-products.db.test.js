// Cheaper products we do not carry, through PostgreSQL. EPA and Google Shopping are stand-ins; synthetic products only.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const { toLookUp, findNewProducts } = require('../services/price-scan/new-products');
const { runShopping } = require('../services/price-scan/shopping');
const { isCheaper } = require('../services/price-scan/find-prices');
const migrations = ['20261224070000_approved_product_generics', '20261224090000_approved_generics_buy_ok', '20261224093000_approved_generics_own_product', '20261228100000_generic_off_for_price', '20261230200000_epa_registrations', '20261230210000_epa_registrations_asked_at']
  .map((name) => require(`../models/migrations/${name}`));
const TABLES = ['products_catalog', 'vendors', 'price_snapshots', 'system_settings'];

describeDb('cheaper products we do not carry', () => {
  const schema = `new_products_${randomUUID().replace(/-/g, '')}`;
  const brand = randomUUID();
  const DAY1 = new Date('2027-01-03T12:00:00Z');
  const later = (days) => new Date(DAY1.getTime() + days * 86400000);
  const spend = new Map([[brand, 500]]);
  const record = (registration, name, fields = {}) => ({
    eparegno: registration, productname: name, product_status: 'Active', cancel_flag: 'No', rup_yn: 'No', formulations: [{ formulation: 'Soluble Concentrate' }],
    active_ingredients: [{ pc_code: '111111', active_ing: 'Zorvexin', active_ing_percent: 9.1 }], pests: [{ pest: 'ANTS' }], sites: [{ site: 'PATIOS' }], ...fields,
  });
  let knex; let epa; let read;

  beforeEach(async () => {
    process.env.GATE_PRICE_SCAN_NEW_PRODUCTS = 'true';
    process.env.GATE_PRICE_SCAN_SHOPPING = 'true';
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    for (const migration of migrations) await migration.up(knex);
    await knex('approved_product_generics').del();
    await knex('vendors').insert([{ name: 'Google Shopping' }, { name: 'Known Store', website: 'https://www.knownstore.com' }]);
    await knex('products_catalog').insert({ id: brand, name: 'Zorvex SC', category: 'insecticide', epa_reg_number: '1234-56', container_size: '32 fl oz', unit_size_oz: 32, active: true });
    epa = [record('1234-56', 'ZORVEX SC'), record('2222-1', 'QUILLMARK SC'), record('2222-2', 'BRINDLE SC', { active_ingredients: [{ pc_code: '111111', active_ing: 'Zorvexin', active_ing_percent: 25 }] })];
    read = jest.fn(async (url) => {
      const last = url.split('/').pop();
      const items = url.includes('/ppls/') ? epa.filter((item) => item.eparegno === last)
        : [...epa.map((item) => ({ eparegnumber: item.eparegno, registrationstatus: 'Registered' })), { eparegnumber: '2222-1-99', registrationstatus: 'Registered' }, { eparegnumber: '3333-1', registrationstatus: 'Cancelled' }];
      return Buffer.from(JSON.stringify({ items }));
    });
  }, 60000);
  afterEach(async () => {
    delete process.env.GATE_PRICE_SCAN_NEW_PRODUCTS;
    delete process.env.GATE_PRICE_SCAN_SHOPPING;
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  const lookUp = (now = DAY1, more = {}) => toLookUp(async () => spend, { conn: knex, now, read, ...more });
  const names = async () => (await lookUp()).map((product) => product.name);
  const shop = (products, price, now, extra = {}) => runShopping(products, { conn: knex, now, client: {
    configured: true,
    request: async (path, body) => {
      if (path.endsWith('/tasks_ready')) return { tasks: [{ result: [{ id: 't1', tag: 'price-scan:epa:2222-1' }] }] };
      return body ? { tasks: body.map(() => ({ status_code: 20100 })) } : { tasks: [{ result: [{ items: [{ title: 'Quillmark SC 32 oz', seller: 'Store A', price, currency: 'USD', ...extra }] }] }] };
    },
  } });
  const ours = { rate: 2, per: 'oz', measure: 'volume', delivered: 64, pack: '32 fl oz', store: 'SiteOne' };
  const finds = (now) => findNewProducts(spend, { conn: knex, now, priceOf: () => ours, isCheaper });

  test('reads each EPA record once, a few a day, and carries on the next day', async () => {
    expect(await lookUp(DAY1, { reads: 2 })).toMatchObject([{ product_id: 'epa:2222-1', name: 'QUILLMARK SC', keyword: 'quillmark sc zorvexin', epaReg: '2222-1' }]);
    expect(read.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['1234-56', '111111', '2222-1']);
    await lookUp(later(1));
    expect(read.mock.calls.slice(3).map(([url]) => url.split('/').pop())).toEqual(['2222-2']);
    await lookUp(later(2));
    expect(read).toHaveBeenCalledTimes(4);
  });

  test('never one we carry or carried, one he already answered about, or a swap for a product he ruled on', async () => {
    expect(await names()).toEqual(['QUILLMARK SC']);
    await knex('approved_product_generics').insert({ product_name: 'Zorvex SC', product_id: brand, generic_name: 'Quillmark SC', approved_on: '2026-12-02', active: false });
    expect(await names()).toEqual([]);
    await knex('approved_product_generics').del();
    await knex('products_catalog').insert({ name: 'Other name', category: 'insecticide', epa_reg_number: '2222-1-77', active: false });
    expect(await names()).toEqual([]);
    await knex('products_catalog').where({ name: 'Other name' }).del();
    await knex('products_catalog').insert({ name: 'Quillmark', category: 'insecticide', epa_reg_number: null, active: false });
    expect(await names()).toEqual([]); // ours by name alone
    await knex('products_catalog').where({ name: 'Quillmark' }).del();
    await knex('products_catalog').where({ id: brand }).update({ name: 'Trelona Zorvex' });
    expect(await names()).toEqual([]);
  });

  test('one EPA stops listing is dropped', async () => {
    await lookUp();
    epa = epa.filter((item) => item.eparegno !== '2222-1');
    expect(await lookUp(later(50))).toEqual([]);
  });

  test('a record EPA does not answer for does not hold up the ones after it', async () => {
    const answer = read.getMockImplementation();
    epa.push(record('1111-1', 'BROKEN SC'));
    read.mockImplementation(async (url) => { if (url.endsWith('/1111-1')) throw new Error('down'); return answer(url); });
    expect(await names()).toEqual(['QUILLMARK SC']);
    read.mockImplementation(answer);
    expect(await names()).toEqual(['BROKEN SC', 'QUILLMARK SC']);
  });

  test('EPA not answering keeps what was read before', async () => {
    await lookUp();
    read.mockRejectedValue(new Error('down'));
    expect(await lookUp(later(40))).toHaveLength(1);
  });

  test('a cheaper price is named with what was checked, and writes no price of ours', async () => {
    const products = await knex('products_catalog').select('*');
    expect(await shop(await lookUp(), 40, DAY1, { delivery_info: { delivery_price: { current: 8 } } })).toMatchObject({ read: 1, kept: 1 });
    expect(await finds(DAY1)).toMatchObject([{ product: 'Zorvex SC', found: 'QUILLMARK SC', registration: '2222-1', lessPct: 0.25, same: 'Zorvexin 9.1%', pests: [1, 1], places: [1, 1], foundPrice: { delivered: 48, store: 'Store A on Google Shopping', estimated: false, checkSeller: true } }]);
    expect(await knex('price_snapshots').select('*')).toEqual([]);
    expect(await knex('products_catalog').select('*')).toEqual(products);
    expect(await knex('approved_product_generics').select('*')).toEqual([]);
    expect(await finds(later(15))).toEqual([]); // the price is old
  });

  test('a seller on our vendor list needs no check', async () => {
    await shop(await lookUp(), 40, DAY1, { seller: 'KnownStore.com', delivery_info: { delivery_price: { current: 0 } } });
    expect(await finds(DAY1)).toMatchObject([{ foundPrice: { store: 'KnownStore.com on Google Shopping', checkSeller: false } }]);
  });

  test('not named when delivery makes it dearer, or when we have no price of ours', async () => {
    await shop(await lookUp(), 40, DAY1, { delivery_info: { delivery_price: { current: 30 } } });
    expect(await finds(DAY1)).toEqual([]);
    await shop(await lookUp(), 40, DAY1, { delivery_info: { delivery_price: { current: 0 } } });
    expect(await findNewProducts(spend, { conn: knex, now: DAY1, priceOf: () => undefined, isCheaper })).toEqual([]);
  });

  test('each is searched for once a week, and only with searches left after what we buy', async () => {
    let asked = 0;
    for (let day = 0; day < 7; day += 1) asked += (await shop(await lookUp(later(day)), 40, later(day))).asked;
    expect(asked).toBe(1);
    const bought = Array.from({ length: 240 }, (_, i) => ({ product_id: `p${i}`, name: `Bought ${i}` }));
    const [found] = await lookUp(later(8));
    expect(found.askToday).toBe(true);
    const sent = [];
    await runShopping([...bought, found], { conn: knex, now: later(8), client: { configured: true, request: async (_path, body) => { sent.push(...(body || [])); return { tasks: [] }; } } });
    expect(sent.map((task) => task.tag).filter((tag) => tag.includes('epa:'))).toEqual([]);
    expect(sent).toHaveLength(240);
  });

  test('those left out when the searches run out go first the next day', async () => {
    epa.push(record('2222-3', 'MARLSTONE SC'), record('2222-4', 'FENWICKE SC'));
    const bought = Array.from({ length: 239 }, (_, i) => ({ product_id: `p${i}`, name: `Bought ${i}` })); // one search left a day
    const asked = [];
    for (let day = 0; day < 4; day += 1) {
      const products = [...bought, ...await lookUp(later(day))];
      await runShopping(products, { conn: knex, now: later(day), client: { configured: true, request: async (_path, body) => { asked.push(...(body || []).map((task) => task.tag).filter((tag) => tag.includes('epa:'))); return { tasks: [] }; } } });
    }
    expect(asked).toEqual(['price-scan:epa:2222-1', 'price-scan:epa:2222-3', 'price-scan:epa:2222-4']);
  });

  test('a list that cannot be read costs only itself: the rest of the check goes on', async () => {
    expect(await toLookUp(async () => { throw new Error('down'); }, { conn: knex, now: DAY1, read })).toEqual([]);
    await knex.schema.dropTable('epa_registrations');
    expect(await finds(DAY1)).toEqual([]);
  });

  test('off, it reads and names nothing', async () => {
    await shop(await lookUp(), 40, DAY1);
    read.mockClear();
    delete process.env.GATE_PRICE_SCAN_NEW_PRODUCTS;
    expect(await lookUp()).toEqual([]);
    expect(await finds(DAY1)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });
});
