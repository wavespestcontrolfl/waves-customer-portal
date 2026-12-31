// Real migrated PostgreSQL, synthetic records, rolled back after every test. The weekly shelf count in the 5:30 AM email.
const { randomUUID } = require('node:crypto');

const mockInfo = jest.fn();
jest.mock('../services/logger', () => ({ info: (...args) => mockInfo(...args), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { checkShelfCount } = require('../services/morning-ops-shelf-count');
const { adjustStock } = require('../services/inventory-operations');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(120000);

postgres('weekly shelf count', () => {
  // Wednesday 5:30 AM Eastern; that week's Monday is Dec 14.
  const WEDNESDAY = new Date('2026-12-16T10:30:00Z');
  const TUESDAY = new Date('2026-12-15T15:00:00Z');
  const LAST_WEEK = new Date('2026-12-09T15:00:00Z');
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockInfo.mockClear();
    trx = await database.transaction();
    // CI suites share the database: whatever they left must not count here.
    await trx('product_inventory_movements').update({ created_at: new Date('2020-01-01') });
    await trx('service_records').update({ service_date: '2020-01-01' });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  const product = async (name, extra = {}) => (await trx('products_catalog')
    .insert({ name, active: true, inventory_unit: 'oz', inventory_on_hand: 40, ...extra }).returning('id'))[0].id;
  const use = async (productId, times, at = LAST_WEEK) => {
    for (let n = 0; n < times; n += 1) {
      await trx('product_inventory_movements').insert({ product_id: productId, movement_type: 'usage', quantity: 1, unit: 'oz', created_at: at });
    }
  };
  const count = (productId, before, after, at = TUESDAY) => trx('product_inventory_movements').insert({
    product_id: productId, movement_type: 'correction', quantity: after - before, unit: 'oz', stock_before: before, stock_after: after,
    created_at: at, metadata: { source: 'admin_manual_adjustment', setTotal: after },
  });
  const run = async (now = WEDNESDAY) => (await checkShelfCount(trx, now)).items;

  test('the ten products used on the most visits before Monday are listed, most used first', async () => {
    for (let n = 1; n <= 11; n += 1) await use(await product(`Fixture ${String(n).padStart(2, '0')}`), n);
    const [item, ...rest] = await run();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ alwaysOpen: true, bucket: 'adam', title: 'Weekly shelf count: 10 products to count', link: '/admin/inventory?tab=products' });
    expect(item.detail).toMatch(/^Fixture 11 \(11 visits\), Fixture 10 \(10 visits\)/);
    expect(item.detail).not.toContain('Fixture 01');
  });

  test('retired products, supplies and use since Monday do not make the list', async () => {
    await use(await product('Fixture Retired', { active: false }), 3);
    await use(await product('Fixture Yard Sign', { category: 'supplies' }), 3);
    await use(await product('Fixture New'), 3, TUESDAY);
    expect(await run()).toEqual([]);
  });

  test('a product counted this week leaves the list, and one counted last week is asked for again', async () => {
    const id = await product('Fixture Spray');
    await use(id, 2);
    await count(id, 40, 40, LAST_WEEK);
    expect((await run())[0].title).toBe('Weekly shelf count: 1 product to count');
    await count(id, 40, 40);
    expect(await run()).toEqual([]);
    expect((await run(new Date('2026-12-21T10:30:00Z')))[0].title).toBe('Weekly shelf count: 1 product to count');
  });

  test('a product with no stock number is ranked by the visits that reported it, and a visit with both counts once', async () => {
    const [{ id: customerId }] = await trx('customers').insert({ first_name: 'Synthetic', last_name: 'Shelf', phone: '+12025550126',
      email: `${randomUUID()}@example.invalid`, property_type: 'residential' }).returning('id');
    const never = await product('Fixture Never Counted', { inventory_on_hand: null });
    const stocked = await product('Fixture Stocked');
    const report = async (day, status, productIds) => {
      const [{ id }] = await trx('service_records').insert({ customer_id: customerId, service_date: day, service_type: 'Fixture', status }).returning('id');
      for (const productId of productIds) await trx('service_products').insert({ service_record_id: id, product_id: productId, product_name: 'Fixture' });
      return id;
    };
    const first = await report('2026-12-09', 'completed', [never, stocked]);
    await trx('product_inventory_movements').insert({ product_id: stocked, movement_type: 'usage', quantity: 1, unit: 'oz',
      service_record_id: first, created_at: LAST_WEEK });
    await report('2026-12-10', 'completed', [never]);
    await report('2026-12-10', 'cancelled', [stocked]);
    await report('2026-12-14', 'completed', [stocked]);
    const [item] = await run();
    expect(item.detail).toMatch(/^Fixture Never Counted \(2 visits\), Fixture Stocked \(1 visit\)\./);
  });

  test('a delivery or a loss is not a count', async () => {
    const id = await product('Fixture Spray');
    await use(id, 1);
    await trx('product_inventory_movements').insert({ product_id: id, movement_type: 'correction', quantity: 20, unit: 'oz',
      stock_before: 40, stock_after: 60, created_at: TUESDAY, metadata: { source: 'siteone_invoice' } });
    expect((await run()).map((item) => item.title)).toEqual(['Weekly shelf count: 1 product to count']);
  });

  test('a count far from the stock number is named, and a close one is only counted', async () => {
    await count(await product('Fixture Short'), 40, 30);
    await count(await product('Fixture Close'), 40, 38);
    const [item] = await run();
    expect(item.title).toBe('The shelf did not match stock for 1 shelf count');
    expect(item.detail).toBe('Fixture Short: stock said 40 oz, the shelf had 30. 1 other count matched within 10%. The count already corrected the number');
    expect(mockInfo).toHaveBeenCalledWith('[shelf-count] {"to_count":0,"counted":2,"far_off":1}');
  });

  test('a count typed wrong and typed again is judged on where it ended', async () => {
    const id = await product('Fixture Typo');
    await count(id, 40, 4);
    await count(id, 4, 40, new Date('2026-12-15T15:05:00Z'));
    expect(await run()).toEqual([]);
  });

  test('more on the shelf than in stock is judged by the same 10% as less', async () => {
    await count(await product('Fixture Over'), 100, 111);
    await count(await product('Fixture Even'), 100, 110);
    const [item] = await run();
    expect(item.title).toBe('The shelf did not match stock for 1 shelf count');
    expect(item.detail).toContain('Fixture Over: stock said 100 oz, the shelf had 111. 1 other count matched');
  });

  test('two counts with use between them are each judged on their own stock number', async () => {
    const id = await product('Fixture Twice');
    await count(id, 100, 80);
    await count(id, 60, 80, new Date('2026-12-16T09:00:00Z'));
    const [item] = await run();
    expect(item.title).toBe('The shelf did not match stock for 2 shelf counts');
    expect(item.detail).toContain('stock said 100 oz, the shelf had 80. Fixture Twice: stock said 60 oz, the shelf had 80');
  });

  test('the first number a product ever got is a count, and never a gap', async () => {
    const id = await product('Fixture First');
    await count(id, 0, 40);
    expect(await run()).toEqual([]);
    await count(id, 0, 30, new Date('2026-12-16T09:00:00Z'));
    expect((await run())[0].detail).toContain('stock said 0 oz, the shelf had 30');
  });

  test('saving a count that matches the stock number is accepted and clears the product', async () => {
    const id = await product('Fixture Exact');
    await use(id, 1);
    const saved = await adjustStock(id, { movementType: 'correction', setTotal: 40, unit: 'oz' }, { trx, conn: trx, idempotencyKey: randomUUID() });
    expect(saved.movement).toMatchObject({ stock_before: '40.0000', stock_after: '40.0000' });
    await trx('product_inventory_movements').where({ id: saved.movement.id }).update({ created_at: TUESDAY });
    expect(await run()).toEqual([]);
  });
});
