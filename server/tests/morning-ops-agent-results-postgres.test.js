// Real migrated PostgreSQL, synthetic records, rolled back after every test. The 5:30 AM email's lines for an Ad Filler whose
// campaigns are paused and for stores that gave Price Match no price.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const gates = require('../config/feature-gates');
const { checkAdFillerRunning, checkPriceMatchStores } = require('../services/morning-ops-agent-results');
const { SOURCE } = require('../services/price-scan/keep-prices');
const { addETDays } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(120000);

postgres('agents that ran for nothing', () => {
  const NOW = new Date();
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    jest.spyOn(gates, 'isEnabled').mockReturnValue(true);
    trx = await database.transaction();
    await trx('vendors').update({ price_scraping_enabled: false });
    await trx('system_settings').where({ key: 'ads.route_fill.last' }).del();
  });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(async () => { await database.destroy(); });

  const lastRun = (campaigns) => trx('system_settings').insert({ key: 'ads.route_fill.last', value: JSON.stringify({ campaigns }), category: 'ads' });
  const campaign = (over) => ({ campaign_id: randomUUID(), campaign_name: 'Fill Pest', action: 'base', status: 'paused', open_stops: 40, ...over });

  test('a paused campaign the Ad Filler wants running is named with its open stops', async () => {
    await lastRun([campaign(), campaign({ campaign_name: 'Fill Lawn', status: 'active' }), campaign({ campaign_name: 'Fill Held', action: 'hold' })]);
    const { items } = await checkAdFillerRunning(trx);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Ad Filler says run, but 1 campaign is paused in Google');
    expect(items[0].detail).toMatch(/^Fill Pest \(40 open stops in 14 days\)\. No ads show/);
  });

  test('nothing to say when every campaign runs, or the Ad Filler never ran', async () => {
    expect(await checkAdFillerRunning(trx)).toEqual({ items: [] });
    await lastRun([campaign({ status: 'active' })]);
    expect(await checkAdFillerRunning(trx)).toEqual({ items: [] });
  });

  async function store(name) {
    const known = await trx('vendors').whereRaw('lower(name) = lower(?)', [name]).first('id');
    if (known) await trx('vendors').where({ id: known.id }).update({ price_scraping_enabled: true, active: true });
    return known ? known.id : (await trx('vendors').insert({ name, price_scraping_enabled: true, active: true }).returning('id'))[0].id;
  }
  const price = async (vendorId, daysAgo) => {
    const [product] = await trx('products_catalog').insert({ name: `Fixture ${randomUUID()}`, active: true }).returning('id');
    await trx('price_snapshots').insert({ product_id: product.id, vendor_id: vendorId, price: 10, quantity: '1 gal', source_type: SOURCE, captured_at: addETDays(NOW, -daysAgo) });
  };

  test('a store with no price all week is named, one that answered is not', async () => {
    const [answered, silent] = [await store('DIY Pest Control'), await store('DoMyOwn')];
    await price(answered, 2);
    await price(silent, 9);
    const { items } = await checkPriceMatchStores(trx, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Price Match got no price from 1 of 2 stores in 7 days');
    expect(items[0].detail).toMatch(/^DoMyOwn\./);
    await price(silent, 1);
    expect(await checkPriceMatchStores(trx, NOW)).toEqual({ items: [] });
  });

  test('says nothing while the store check is switched off', async () => {
    await store('DoMyOwn');
    gates.isEnabled.mockReturnValue(false);
    expect(await checkPriceMatchStores(trx, NOW)).toEqual({ items: [] });
  });
});
