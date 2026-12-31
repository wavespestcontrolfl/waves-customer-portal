const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

// The weekly check keeps the prices it proves (owner plan 2026-12-23). A kept price waits for a person: it changes no cost, no
// best price and no price list row, and it is not a card to decide. Everything runs in a transaction that is rolled back.
d('keeping the prices of the weekly check', () => {
  const NOW = new Date('2026-12-28T13:00:00Z'); // a Monday, 8 AM ET
  const ROLLBACK = new Error('rollback');
  let db; let keepPrices; let SOURCE; let recalcBestPrice;

  beforeAll(() => {
    db = require('../models/db');
    ({ keepPrices, SOURCE } = require('../services/price-scan/keep-prices'));
    ({ recalcBestPrice } = require('../routes/admin-inventory'));
  });
  afterAll(async () => { await db.destroy(); });

  const offer = (vendorId, fields = {}) => ({
    vendor_id: vendorId, vendor: 'Solutions Pest & Lawn', name: 'Keep Test SC 78 oz', price: 50, quantity: '78 oz', availability: 'in_stock',
    source_url: 'https://www.solutionsstores.com/keep-test', shipping: { amount: 0, basis: 'free' }, ...fields,
  });

  const seeded = async (fn) => {
    await expect(db.transaction(async (trx) => {
      const [siteone] = await trx('vendors').insert({ name: 'Keep Test SiteOne' }).returning('id');
      const [other] = await trx('vendors').insert({ name: 'Keep Test Store' }).returning('id');
      const [product] = await trx('products_catalog').insert({
        name: 'Keep Test SC', category: 'Insecticide', active_ingredient: 'x', epa_reg_number: 'x', formulation: 'SC', active: true,
        container_size: '78 oz', unit_size_oz: 78,
      }).returning('id');
      await trx('vendor_pricing').insert({
        product_id: product.id, vendor_id: siteone.id, price: 99, price_amount: 99, quantity: '78 oz', is_active: true, approval_status: 'approved',
      });
      await recalcBestPrice(product.id, trx);
      const everythingThatPrices = async () => ({
        product: await trx('products_catalog').where({ id: product.id }).first(),
        list: await trx('vendor_pricing').where({ product_id: product.id }).orderBy('id'),
        cards: await trx('price_approval_events').where({ product_id: product.id }),
      });
      const kept = () => trx('price_snapshots').where({ product_id: product.id, source_type: SOURCE }).orderBy('price');
      const run = (offers, now = NOW) => keepPrices([{ product: { product_id: product.id, name: 'Keep Test SC' }, scan: { verified: offers } }], { conn: trx, now });
      await fn({ trx, product, other, everythingThatPrices, kept, run });
      throw ROLLBACK;
    })).rejects.toBe(ROLLBACK);
  };

  test('a kept price half of ours changes no cost, no best price, no price list row and no approval card', () => seeded(async ({ trx, product, other, everythingThatPrices, kept, run }) => {
    const before = await everythingThatPrices();
    expect(Number(before.product.best_price)).toBe(99);
    expect(await run([offer(other.id)])).toBe(1);
    expect(await everythingThatPrices()).toEqual(before);
    // Not even when something else has the best price worked out again.
    await recalcBestPrice(product.id, trx);
    expect(Number((await everythingThatPrices()).product.best_price)).toBe(99);
    const [row] = await kept();
    expect(row).toMatchObject({ vendor_id: other.id, vendor_pricing_id: null, quantity: '78 oz', requires_approval: true, source_url: 'https://www.solutionsstores.com/keep-test' });
    expect(Number(row.price)).toBe(50);
    expect(Number(row.shipping_estimate)).toBe(0);
  }));

  test('the other packs of a page are kept beside ours', () => seeded(async ({ trx, product, other, kept }) => {
    const scan = { verified: [offer(other.id)], otherPacks: [offer(other.id, { quantity: '2.5 gal', price: 180 })] };
    expect(await keepPrices([{ product: { product_id: product.id, name: 'Keep Test SC' }, scan }], { conn: trx, now: NOW })).toBe(2);
    expect((await kept()).map((row) => [row.quantity, Number(row.price)])).toEqual([['78 oz', 50], ['2.5 gal', 180]]);
  }));

  test('a guessed delivery cost is kept as unknown, not as a number', () => seeded(async ({ other, kept, run }) => {
    await run([offer(other.id, { shipping: { amount: 15, basis: 'estimated' } })]);
    const [row] = await kept();
    expect(row.shipping_estimate).toBeNull();
    expect(row.metadata.shipping).toBe('estimated');
  }));

  test('no size and no page are not kept; sold out is kept as sold out, and is not counted as a price', () => seeded(async ({ other, run, kept }) => {
    expect(await run([offer(other.id, { availability: 'out_of_stock' }), offer(other.id, { quantity: null }), offer(other.id, { source_url: null })])).toBe(0);
    expect((await kept()).map((row) => [Number(row.price), row.availability_status, row.requires_approval])).toEqual([[50, 'out_of_stock', true]]);
  }));

  test('the check run again on Tuesday adds only what changed; the next Monday keeps the price again', () => seeded(async ({ other, run, kept }) => {
    await run([offer(other.id)]);
    expect(await run([offer(other.id), offer(other.id, { price: 48 })], new Date('2026-12-29T14:00:00Z'))).toBe(1);
    expect(await run([offer(other.id)], new Date('2027-01-04T13:00:00Z'))).toBe(1);
    expect((await kept()).map((row) => Number(row.price))).toEqual([48, 50, 50]);
  }));

  test('the same price from another seller, or with another guess, is news', () => seeded(async ({ other, run, kept }) => {
    const guess = (amount, seller) => offer(other.id, { seller_name: seller, shipping: { amount, basis: 'estimated' } });
    await run([guess(0, 'Walmart.com')]);
    expect(await run([guess(15, 'Walmart.com')], new Date('2026-12-29T13:00:00Z'))).toBe(1);
    expect(await run([guess(15, 'Somebody LLC')], new Date('2026-12-29T14:00:00Z'))).toBe(1);
    expect(await run([guess(15, 'Somebody LLC')], new Date('2026-12-29T15:00:00Z'))).toBe(0);
    expect(await kept()).toHaveLength(3);
  }));

  test('back in stock at the same price a day later is kept again', () => seeded(async ({ other, run, kept }) => {
    await run([offer(other.id)]);
    await run([offer(other.id, { availability: 'out_of_stock' })], new Date('2026-12-29T13:00:00Z'));
    await run([offer(other.id)], new Date('2026-12-29T20:00:00Z'));
    expect(await kept()).toHaveLength(3);
  }));

  test('the same price with another delivery cost is news, also when the cost was a guess before', () => seeded(async ({ other, run, kept }) => {
    const tuesday = new Date('2026-12-29T14:00:00Z');
    const guessed = offer(other.id, { shipping: { amount: 15, basis: 'estimated' } });
    const flat = offer(other.id, { shipping: { amount: 15, basis: 'published_rule' } });
    expect(await run([guessed])).toBe(1);
    expect(await run([guessed, flat, offer(other.id)], tuesday)).toBe(2);
    expect((await kept()).map((row) => (row.shipping_estimate == null ? null : Number(row.shipping_estimate))).sort()).toEqual([0, 15, null]);
  }));

  test('a save that fails costs the check nothing but the kept prices', async () => {
    const conn = () => { throw new Error('no database'); };
    expect(await keepPrices([{ product: { product_id: 'p' }, scan: { verified: [offer('v')] } }], { conn, now: NOW })).toBe(0);
  });
});
