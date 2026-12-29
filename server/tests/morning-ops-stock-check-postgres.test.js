// Real migrated PostgreSQL, synthetic records, rolled back after every test. The 5:30 AM email's lines on whether the
// products on service reports match what came off stock.
const { randomUUID } = require('node:crypto');

const mockInfo = jest.fn();
jest.mock('../services/logger', () => ({ info: (...args) => mockInfo(...args), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { checkReportStock } = require('../services/morning-ops-stock-check');
const { etDateString, addETDays } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(120000);

postgres('service reports against stock', () => {
  const NOW = new Date();
  const day = (n) => etDateString(addETDays(NOW, -n));
  let database;
  let trx;
  let customerId;
  let productId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockInfo.mockClear();
    trx = await database.transaction();
    // CI suites share the database: whatever they left must not count here.
    await trx('service_records').update({ service_date: '2020-01-01' });
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Stock', phone: '+12025550124',
      email: `${customerId}@example.invalid`, property_type: 'residential',
    });
    [{ id: productId }] = await trx('products_catalog')
      .insert({ name: 'Fixture Granules', active: true, inventory_unit: 'lb', inventory_on_hand: 50 }).returning('id');
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function visit({ daysAgo = 1, type = 'Fixture Service', notes = {} } = {}) {
    const [stop] = await trx('scheduled_services')
      .insert({ customer_id: customerId, scheduled_date: day(daysAgo), service_type: type, status: 'completed' }).returning('id');
    const [record] = await trx('service_records').insert({
      customer_id: customerId, scheduled_service_id: stop.id, service_date: day(daysAgo), service_type: type, status: 'completed',
      structured_notes: JSON.stringify(notes),
    }).returning('id');
    return { stopId: stop.id, recordId: record.id };
  }
  const line = async ({ recordId }) => (await trx('service_products')
    .insert({ service_record_id: recordId, product_id: productId, product_name: 'Fixture Granules', total_amount: 5, amount_unit: 'lb' }).returning('id'))[0].id;
  const takeOff = async ({ stopId, recordId }, lineId, extra = {}) => (await trx('product_inventory_movements').insert({
    product_id: productId, service_record_id: recordId, service_product_id: lineId, scheduled_service_id: stopId, movement_type: 'usage',
    quantity: 5, unit: 'lb', stock_before: 50, stock_after: 45, ...extra,
  }).returning('id'))[0].id;
  const save = ({ recordId }, saved) => trx('service_records').where({ id: recordId })
    .update({ structured_notes: JSON.stringify({ inventoryDeductions: [{ productId, status: 'deducted', ...saved }] }) });
  const count = (daysAgo) => trx('product_inventory_movements').insert({
    product_id: productId, movement_type: 'correction', quantity: 50, unit: 'lb',
    metadata: { source: 'owner_count', countedAt: addETDays(NOW, -daysAgo).toISOString() },
  });
  const run = async () => (await checkReportStock(trx, NOW)).items;

  async function closed(options) {
    const done = await visit(options);
    const lineId = await line(done);
    const movementId = await takeOff(done, lineId);
    await save(done, { movementId, serviceProductId: lineId });
    return { ...done, lineId, movementId };
  }

  test('a report whose product came off once has nothing to say', async () => {
    await closed();
    expect(await run()).toEqual([]);
    expect(mockInfo).toHaveBeenCalledWith('[report-stock] {"twice":0,"added":0,"removed":0,"missed":0,"no_product":0}');
  });

  test('two lines of one report that use the same amount are not a double', async () => {
    const done = await closed();
    await takeOff(done, await line(done));
    expect(await run()).toEqual([]);
  });

  test('a product added to the report later is listed until the shelf is counted', async () => {
    await line(await visit({ daysAgo: 3 }));
    const [item] = await run();
    expect(item).toMatchObject({ bucket: 'adam', title: 'Stock is off for 1 product line of service reports' });
    expect(item.detail).toContain('On the report but never came off: Fixture Granules (Synthetic S)');
    await count(1);
    expect(await run()).toEqual([]);
  });

  test('a product taken off the report later is listed, and a line written again is not', async () => {
    const done = await closed();
    await trx('service_products').where({ id: done.lineId }).del();
    expect((await run())[0].detail).toContain('Came off but no longer on the report: Fixture Granules (Synthetic S)');
    await line(done);
    expect(await run()).toEqual([]);
  });

  test('one line taken off twice, and a visit closed twice, are listed', async () => {
    const first = await closed();
    await takeOff(first, first.lineId);
    const second = await closed();
    const [again] = await trx('service_records').insert({
      customer_id: customerId, scheduled_service_id: second.stopId, service_date: day(1), service_type: 'Fixture Service', status: 'completed',
    }).returning('id');
    await takeOff({ stopId: second.stopId, recordId: again.id }, await line({ recordId: again.id }));
    const [item] = await run();
    expect(item.title).toBe('Stock is off for 2 product lines of service reports');
    expect(item.detail).toContain('Came off twice: Fixture Granules (Synthetic S), Fixture Granules (Synthetic S).');
  });

  test('a double is still found after a recap writes the lines again, and two real lines are still not one', async () => {
    const doubled = await closed();
    await takeOff(doubled, doubled.lineId);
    const twoLines = await visit();
    const [a, b] = [await line(twoLines), await line(twoLines)];
    const saved = [];
    for (const id of [a, b]) saved.push({ productId, status: 'deducted', movementId: await takeOff(twoLines, id), serviceProductId: id });
    await trx('service_records').where({ id: twoLines.recordId }).update({ structured_notes: JSON.stringify({ inventoryDeductions: saved }) });
    for (const recapped of [doubled, twoLines]) {
      await trx('service_products').where({ service_record_id: recapped.recordId }).del();
      await line(recapped);
    }
    const [item] = await run();
    expect(item.title).toBe('Stock is off for 1 product line of service reports');
    expect(item.detail).toContain('Came off twice: Fixture Granules (Synthetic S).');
  });

  test('every mismatch is named, however many', async () => {
    for (let i = 0; i < 5; i += 1) await line(await visit());
    const [item] = await run();
    expect(item.detail.match(/Fixture Granules \(Synthetic S\)/g)).toHaveLength(5);
  });

  test('a line the completion could not take off is counted once, from the Missed list', async () => {
    const done = await visit();
    await save(done, { status: 'not_deducted', amount: 5, amountUnit: 'lb', serviceProductId: await line(done) });
    const items = await run();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Stock is off for 1 product line of service reports', link: '/admin/inventory?tab=missed-stock' });
    expect(items[0].detail).toContain('Did not come off when the visit was closed: 1, listed in Inventory under Missed');
  });

  test('a visit with no product is listed only when that service nearly always has one', async () => {
    for (let i = 0; i < 9; i += 1) await closed({ daysAgo: 20 });
    await visit();
    await visit({ type: 'Fixture Check' });
    await visit({ notes: { visitOutcome: 'customer_declined' } });
    await visit({ notes: { noPesticideApplied: true } });
    const items = await run();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ bucket: 'office', title: '1 finished visit with no product on the report' });
    expect(items[0].detail).toContain('Synthetic S (Fixture Service)');
  });

  test('visits over a week old are left out', async () => {
    await line(await visit({ daysAgo: 9 }));
    expect(await run()).toEqual([]);
  });
});
