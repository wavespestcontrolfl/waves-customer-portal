'use strict';
// The company's stock split between two trucks, on a real database (rolled back). Every name is synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockHeld = { trx: null };
jest.mock('../models/db', () => {
  const target = (...args) => mockHeld.trx(...args);
  return new Proxy(target, { get: (_, key) => { const value = mockHeld.trx[key]; return typeof value === 'function' ? value.bind(mockHeld.trx) : value; } });
});
const mockUser = { role: 'admin' };
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technicianId: mockUser.id, techRole: mockUser.role, technician: { id: mockUser.id, role: mockUser.role }, user: { id: mockUser.id, role: mockUser.role } }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res, next) => (mockUser.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const split = { ...require('../services/truck-split'), ...require('../services/truck-split-changes') };
const operations = require('../services/inventory-operations');
const { recordTruckCount, stockOnTrucks } = require('../services/truck-stock');
const { stockHoldFor } = require('../services/inventory-count-guard');
const { TRUCK_KINDS } = require('../services/truck-bell-kinds');
const { TRAPS_RETURNED_SOURCE } = require('../services/trap-stock-usage');
const { listMissedStock } = require('../services/missed-stock');

jest.setTimeout(30000);

postgres('stock split between two trucks', () => {
  let database; let trx; let sam; let alex; let samTruck; let alexTruck; let product;
  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const technician = (name, created_at) => insert('technicians', { name, email: `${randomUUID()}@example.invalid`, role: 'technician', active: true, employment_status: 'active', created_at });
  const truck = (name, holder) => insert('equipment', { name, category: 'vehicle', status: 'active', assigned_to: holder });
  const newProduct = (onHand, over = {}) => insert('products_catalog', { name: `Sample Product ${randomUUID()}`, active: true, inventory_unit: 'fl_oz', inventory_on_hand: onHand, ...over });
  const row = () => trx('products_catalog').where({ id: product }).first();
  const total = async () => Number((await row()).inventory_on_hand);
  const read = async () => (await split.splitOf([await row()])).get(product);
  const amounts = async () => { const now = await read(); return [...now.trucks.map(({ raw }) => raw), now.unnamed, now.difference]; };
  const adjust = (input, options) => split.adjustForOffice(product, { unit: 'fl_oz', ...input }, { actorId: sam, source: 'admin_manual_adjustment', allowConversion: false, ...options });
  const moveOver = (quantity, options) => split.moveBetweenTrucks(product, { fromTechnicianId: sam, toTechnicianId: alex, quantity }, { actorId: sam, ...options });
  // What a visit's close-out writes (complete-scheduled-service.js), through the same count guard.
  const visit = async (who, used, { arrived = new Date(Date.now() + 60000) } = {}) => {
    const scheduledService = { technician_id: who, arrived_at: arrived };
    const held = await stockHoldFor(trx, product, { scheduledService });
    const before = await total();
    const after = held ? before : before - used;
    await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: after });
    const customer = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const job = await insert('scheduled_services', { customer_id: customer, technician_id: who, service_type: 'Pest Control', scheduled_date: '2026-12-30', window_start: '09:00:00', status: 'completed', arrived_at: arrived });
    await insert('product_inventory_movements', { product_id: product, technician_id: who, scheduled_service_id: job, movement_type: 'usage', quantity: used, unit: 'fl_oz', stock_before: before, stock_after: after, created_at: trx.raw('clock_timestamp()'), metadata: held || {} });
    return insert('service_records', { customer_id: customer, scheduled_service_id: job, technician_id: who, service_type: 'Pest Control', service_date: '2026-12-30', started_at: arrived, status: 'completed',
      structured_notes: { inventoryDeductions: [{ productId: product, status: 'not_deducted', amount: used, amountUnit: 'cup' }] } });
  };
  const bells = async (prefix) => (await TRUCK_KINDS.find((kind) => kind.prefix === prefix).load()).filter(({ metadata }) => metadata.productId === product);

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockHeld.trx = trx;
    await trx('equipment').where({ category: 'vehicle' }).update({ assigned_to: null });
    // Alex's record is older, but Sam is the one who has been using stock.
    [alex, sam] = [await technician('Alex Sample', '2026-01-01'), await technician('Sam Sample', '2026-02-01')];
    [samTruck, alexTruck] = [await truck('Truck A', sam), await truck('Truck B', null)];
    product = await newProduct(148);
    await insert('product_inventory_movements', { product_id: await newProduct(0), technician_id: sam, movement_type: 'usage', quantity: 1, unit: 'fl_oz', created_at: '2026-12-01' });
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());
  const start = async () => { await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex }); return split.startTrucks(trx); };

  test('a product with none, getting its first delivery right now, makes the start wait for the next try', async () => {
    const other = await database.transaction(); // a delivery that is not saved yet, on its own connection
    try {
      const [empty] = await other('products_catalog').whereRaw('COALESCE(inventory_on_hand, 0) = 0').orderBy('id').limit(1).forUpdate().select('id');
      expect(empty).toBeTruthy();
      await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
      await expect(trx.transaction((inner) => split.startTrucks(inner))).rejects.toMatchObject({ code: '55P03' });
    } finally { await other.rollback(); }
    expect(await split.startTrucks(trx)).toBe(true);
  });

  test('one truck: nothing is split, and the stock form works as it always has', async () => {
    expect(await split.startTrucks(trx)).toBe(false);
    expect(await split.splitOf([await row()])).toEqual(new Map());
    await adjust({ movementType: 'restock', quantity: 2 });
    await adjust({ movementType: 'correction', setTotal: 100 });
    expect(await total()).toBe(100);
    expect(await bells('truck-restock:')).toEqual([]);
  });

  test('the second truck starts it once: all of it is with the technician who was using stock', async () => {
    expect(await start()).toBe(true);
    const now = await read();
    expect(now.trucks.map(({ name, amount }) => [name, amount]).sort()).toEqual([['Alex', 0], ['Sam', 148]]);
    expect([now.unnamed, now.difference, await total()]).toEqual([0, 0, 148]);
    await moveOver(48);
    const onTruck = await stockOnTrucks([{ id: samTruck, technicianId: sam }], trx);
    expect(onTruck[sam].find(({ productId }) => productId === product)).toMatchObject({ amount: 100, fromStart: true });
    await adjust({ technicianId: sam, movementType: 'restock', quantity: 5 }); // bought since: the truck page lists it
    expect((await stockOnTrucks([{ id: samTruck, technicianId: sam }], trx))[sam].find(({ productId }) => productId === product)).toEqual(expect.not.objectContaining({ fromStart: true }));
    // A truck in the shop and back again is not a new start.
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: null });
    expect(await split.splitOf([await row()])).toEqual(new Map());
    expect(await start()).toBe(false);
    expect((await amounts()).sort((a, b) => a - b)).toEqual([0, 0, 48, 105]);
  });

  // Trucks come oldest record first: [Alex, Sam, unnamed, difference].
  test('a visit, a restock, a move and a count each change only the truck they are for', async () => {
    await start();
    await moveOver(50);
    expect([await amounts(), await total()]).toEqual([[50, 98, 0, 0], 148]);
    await visit(alex, 6);
    expect([await amounts(), await total()]).toEqual([[44, 98, 0, 0], 142]);
    await adjust({ technicianId: alex, movementType: 'restock', quantity: 78 });
    expect([await amounts(), await total()]).toEqual([[122, 98, 0, 0], 220]);
    await adjust({ technicianId: sam, movementType: 'damaged_lost', quantity: 8 });
    expect([await amounts(), await total()]).toEqual([[122, 90, 0, 0], 212]);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 100 });
    expect([await amounts(), await total()]).toEqual([[100, 90, 0, 0], 190]);
    expect(await stockOnTrucks([{ id: samTruck, technicianId: sam }, { id: alexTruck, technicianId: alex }], trx)).toEqual({
      [alex]: expect.arrayContaining([expect.objectContaining({ productId: product, amount: 100 })]),
      [sam]: expect.arrayContaining([expect.objectContaining({ productId: product, amount: 90 })]),
    });
  });

  test("a visit done before a count and closed after it: the counted truck has it already, the other truck's still comes off", async () => {
    await start();
    await moveOver(48);
    const before = new Date(Date.now() - 60 * 60000);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 90 });
    await visit(sam, 10, { arrived: before });
    expect([await amounts(), await total()]).toEqual([[48, 90, 0, 0], 138]);
    await visit(alex, 8, { arrived: new Date(Date.now() - 1000) });
    expect([await amounts(), await total()]).toEqual([[40, 90, 0, 0], 130]);
  });

  test('a visit under way when the second truck started still comes off its truck', async () => {
    const before = new Date(Date.now() - 60 * 60000);
    await start();
    await visit(sam, 10, { arrived: before });
    await visit(alex, 1, { arrived: before });
    expect([await amounts(), await total()]).toEqual([[-1, 138, 0, 0], 137]);
  });

  test('a visit the company count already had, closed after the start, comes off no truck', async () => {
    const before = new Date(Date.now() - 60 * 60000);
    await adjust({ movementType: 'correction', setTotal: 120 });
    await start();
    await visit(sam, 10, { arrived: before });
    expect([await amounts(), await total()]).toEqual([[0, 120, 0, 0], 120]);
  });

  test("a truck's count from before the start is history: it neither adds to the stock nor hides the start", async () => {
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: alex });
    await recordTruckCount({ technicianId: alex, truckId: samTruck, productId: product, quantity: 30, unit: 'fl oz', actor: { id: alex, role: 'technician' } }, trx);
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: sam });
    await start();
    expect([await amounts(), await total()]).toEqual([[0, 148, 0, 0], 148]);
  });

  test('counting one truck is no proof of the whole: a reorder waits until every truck is counted', async () => {
    await start();
    expect(await split.allCountedAt(product, trx)).toBeNull();
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 148 });
    expect(await split.allCountedAt(product, trx)).toBeNull();
    const samCounted = new Date();
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 0 });
    const both = await split.allCountedAt(product, trx);
    expect(both.getTime()).toBeLessThanOrEqual(samCounted.getTime());
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 1 });
    expect(await split.allCountedAt(product, trx)).toEqual(both);
  });

  test("a count of one truck does not clear what the other truck's visits missed", async () => {
    await start();
    await moveOver(48);
    const missed = { [sam]: await visit(sam, 1, { arrived: new Date(Date.now() - 1000) }), [alex]: await visit(alex, 1, { arrived: new Date(Date.now() - 1000) }) };
    const open = async () => (await listMissedStock({ conn: trx, now: new Date('2026-12-31T12:00:00Z') })).products.filter(({ productId }) => productId === product).flatMap(({ visits }) => visits.map(({ recordId }) => recordId));
    expect((await open()).sort()).toEqual(Object.values(missed).sort());
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 99 });
    expect(await open()).toEqual([missed[alex]]);
  });

  test("a technician's own count goes into the total with the office's count, and an earlier visit closed later is not taken off twice", async () => {
    await start();
    await moveOver(50);
    const used = new Date(Date.now() - 1000);
    await recordTruckCount({ technicianId: alex, truckId: alexTruck, productId: product, quantity: 40, unit: 'fl oz', actor: { id: alex, role: 'technician' } }, trx);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    await visit(alex, 10, { arrived: used });
    expect([await amounts(), await total()]).toEqual([[40, 100, 0, 0], 140]);
  });

  test('an amount added to one truck is never a count, whatever its reason says', async () => {
    await start();
    await adjust({ technicianId: alex, movementType: 'correction', quantity: 5, reason: 'Physical count correction' });
    expect([await amounts(), await total()]).toEqual([[5, 148, 0, 0], 153]);
    expect(await split.allCountedAt(product, trx)).toBeNull();
  });

  test("a count sent after a truck stopped is refused: it never becomes the company's total", async () => {
    await start();
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: null });
    await expect(adjust({ technicianId: alex, movementType: 'correction', setTotal: 20 })).rejects.toMatchObject({ statusCode: 409, code: 'trucks_changed' });
    await expect(moveOver(5)).rejects.toMatchObject({ statusCode: 409, code: 'trucks_changed' });
    expect(await total()).toBe(148);
  });

  test('stock left by a driver who went stays in the total until every truck is counted', async () => {
    await start();
    await moveOver(48);
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 90 });
    expect([await amounts(), await total()]).toEqual([[90, 0, 0, 48], 138]);
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 40 });
    expect([await amounts(), await total()]).toEqual([[90, 40, 0, 0], 130]);
  });

  test.each([['their truck', 0], ['the other truck', 1]])('the first driver leaves before the other truck was ever counted, and %s is counted first', async (_, first) => {
    await start();
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: joe });
    const counts = [{ technicianId: joe, setTotal: 138 }, { technicianId: alex, setTotal: 10 }];
    await adjust({ ...counts[first], movementType: 'correction' });
    expect(await total()).toBe(148);
    await adjust({ ...counts[1 - first], movementType: 'correction' });
    expect([(await read()).difference, await total()]).toEqual([0, 148]);
  });

  test('the new driver finds nothing: what the last one had stays in the total until the other truck is counted too', async () => {
    await start();
    await moveOver(48);
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 0 });
    expect([await amounts(), await total()]).toEqual([[100, 0, 0, 48], 148]);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect([await amounts(), await total()]).toEqual([[100, 0, 0, 0], 100]);
  });

  test('a count from before a truck changed hands does not settle where its stock went', async () => {
    await start();
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 0 });
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 0 });
    expect(await total()).toBe(148);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 148 });
    expect([(await read()).difference, await total()]).toEqual([0, 148]);
  });

  test('after a truck changed hands, old counts are no proof that all of it was counted: a paid reorder waits', async () => {
    await start();
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 148 });
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 0 });
    expect(await split.allCountedAt(product, trx)).not.toBeNull();
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: joe });
    expect(await split.allCountedAt(product, trx)).toBeNull();
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 0 });
    expect(await split.allCountedAt(product, trx)).toBeNull();
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 0 });
    expect(await split.allCountedAt(product, trx)).not.toBeNull();
  });

  test('a count of everything while one truck was away is no proof once it is back with stock of its own', async () => {
    await start();
    await moveOver(48);
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: null });
    await adjust({ movementType: 'correction', setTotal: 100 });
    expect(await split.allCountedAt(product, trx)).not.toBeNull();
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
    expect(await split.allCountedAt(product, trx)).toBeNull();
  });

  test('a driver whose stock was counted on the truck they left comes back with none', async () => {
    await start();
    await moveOver(48);
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 48 });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    await truck('Truck C', alex);
    expect(Object.fromEntries((await read()).trucks.map(({ name, raw }) => [name, raw]))).toEqual({ Alex: 0, Sam: 100, Joe: 48 });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect(await total()).toBe(148);
    await moveOver(8);
    expect(Object.fromEntries((await read()).trucks.map(({ name, raw }) => [name, raw]))).toEqual({ Alex: 8, Sam: 92, Joe: 48 });
  });

  test('a driver back before everything was counted: no order of counting adds stock', async () => {
    await start();
    await moveOver(100);
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 25 });
    expect(await total()).toBe(148);
    await truck('Truck C', alex);
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 25 });
    expect(await total()).toBe(148);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 75 });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 48 });
    expect([(await read()).difference, await total()]).toEqual([0, 148]);
  });

  test('a driver who left closes a visit from before every truck was counted: its use is not taken off again', async () => {
    await start();
    await moveOver(48);
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    const used = new Date(Date.now() - 1000);
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 40 });
    await visit(alex, 1, { arrived: used });
    expect(await total()).toBe(147); // one truck counted is no proof yet
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 40 });
    expect(await total()).toBe(140);
    await visit(alex, 8, { arrived: used });
    await visit(null, 8, { arrived: used }); // or names nobody
    expect([(await read()).difference, await total()]).toEqual([0, 140]);
  });

  test('a truck counted at zero still lists the product, so a wrong zero can be counted again', async () => {
    await start();
    const listed = async () => ((await stockOnTrucks([{ id: samTruck, technicianId: sam }, { id: alexTruck, technicianId: alex }], trx))[alex] || []).map(({ productId, amount }) => [productId, amount]);
    expect(await listed()).toEqual([]);
    await recordTruckCount({ technicianId: alex, truckId: alexTruck, productId: product, quantity: 0, unit: 'fl oz', actor: { id: alex, role: 'technician' } }, trx);
    expect(await listed()).toEqual([[product, 0]]);
  });

  test('a truck given up while the start waited: nothing starts', async () => {
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
    const lock = jest.spyOn(operations, 'lockCatalogCreate').mockImplementationOnce(() => trx('equipment').where({ id: alexTruck }).update({ assigned_to: null }));
    expect(await split.startTrucks(trx)).toBe(false);
    lock.mockRestore();
    expect(await split.splitTrucks(trx)).toBeNull();
    expect(await trx('product_inventory_movements').where({ product_id: product })).toEqual([]);
  });

  test('a delivery in the same millisecond as a count, and after it, is on the truck', async () => {
    await start();
    const { rows: [{ at }] } = await trx.raw("SELECT (date_trunc('milliseconds', clock_timestamp()) + interval '1 second')::text AS at");
    const saved = (type, quantity, micros) => insert('product_inventory_movements', { product_id: product, technician_id: sam, movement_type: type, quantity, unit: 'fl_oz', stock_before: 148, stock_after: 148, metadata: {}, created_at: trx.raw('?::timestamptz + ? * interval \'1 microsecond\'', [at, micros]) });
    await saved('restock', 5, 100);
    await saved('truck_count', 100, 200);
    await saved('restock', 6, 300);
    expect((await amounts())[1]).toBe(106);
  });

  test('a count of everything while one truck was away is newer than what a later truck count carries over', async () => {
    await start();
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 48 });
    const arrived = new Date();
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: null });
    await new Promise((done) => { setTimeout(done, 5); });
    await adjust({ movementType: 'correction', setTotal: 180 });
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect(await stockHoldFor(trx, product, { scheduledService: { technician_id: alex, arrived_at: arrived } })).toMatchObject({ stockUnchanged: 'used_before_latest_count' });
  });

  test('one truck used more than all of them hold: counting the other leaves the total below zero, with its alert', async () => {
    await start();
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 5 });
    await visit(alex, 10);
    expect(await total()).toBe(-5);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 5 });
    expect(await total()).toBe(-5);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 2 });
    expect([await amounts(), await total()]).toEqual([[2, 5, 0, 0], 7]);
  });

  test('what is saved after a count is after it, even in a transaction that began before', async () => {
    await start();
    await new Promise((done) => { setTimeout(done, 5); }); // this test's one transaction began long before
    await trx('product_inventory_movements').insert({ product_id: product, technician_id: sam, movement_type: 'restock', quantity: 6, unit: 'fl_oz', stock_before: 148, stock_after: 154 });
    expect((await amounts())[1]).toBe(154);
  });

  test('a loss saved while one truck was away is not undone by counting it when it is back', async () => {
    await start();
    await moveOver(48);
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: null });
    await adjust({ movementType: 'damaged_lost', quantity: 10 });
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
    expect((await amounts())[3]).toBe(-10);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 48 });
    expect(await total()).toBe(138);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 90 });
    expect([await amounts(), await total()]).toEqual([[48, 90, 0, 0], 138]);
  });

  test.each([0, null])('with nothing in stock anywhere (%s) the split still starts, so the first delivery is asked about', async (inventory_on_hand) => {
    await trx('products_catalog').update({ inventory_on_hand });
    expect(await start()).toBe(true);
    const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 78 }, { trx, source: 'siteone_invoice' });
    expect((await bells('truck-restock:')).map(({ id }) => id)).toEqual([movement.id]);
  });

  test('a delivery for a technician with no truck asks which truck, and one for a driver who left does not', async () => {
    await start();
    const kim = await technician('Kim Sample', '2026-04-01');
    const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 20 }, { trx, technicianId: kim, source: 'siteone_invoice' });
    await insert('product_inventory_movements', { product_id: await newProduct(5), technician_id: kim, movement_type: 'usage', quantity: 1, unit: 'fl_oz', created_at: trx.raw('clock_timestamp()') }); // helped on a visit
    await adjust({ technicianId: alex, movementType: 'restock', quantity: 6 });
    await moveOver(4);
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: await technician('Joe Sample', '2026-03-01') });
    expect((await bells('truck-restock:')).map(({ id }) => id)).toEqual([movement.id]);
    await expect(adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 })).rejects.toMatchObject({ code: 'restock_needs_truck' });
  });

  test('the office holds the trucks still while it changes one, with the lock Equipment takes', async () => {
    await start();
    const held = async () => Number((await trx.raw("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()")).rows[0].count);
    // Both drivers get another truck, as the start took the locks of the first two in this transaction.
    await trx('equipment').whereIn('id', [samTruck, alexTruck]).update({ assigned_to: null });
    await truck('Truck C', sam);
    await truck('Truck D', alex);
    const before = await held();
    await adjust({ technicianId: sam, movementType: 'restock', quantity: 1 });
    expect(await held() - before).toBe(2);
  });

  test('a delivery for someone whose truck was given away before it came asks which truck', async () => {
    await start();
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: await technician('Joe Sample', '2026-03-01') });
    const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 3 }, { trx, technicianId: alex, source: 'siteone_invoice' });
    expect((await bells('truck-restock:')).map(({ id }) => id)).toEqual([movement.id]);
    await expect(operations.attributeMovementTechnician(movement.id, alex, { trx, actorId: sam })).rejects.toMatchObject({ statusCode: 409 });
    // Alex gets another truck: the delivery is still the office's to place.
    await truck('Truck C', alex);
    expect((await bells('truck-restock:')).map(({ id }) => id)).toEqual([movement.id]);
    await operations.attributeMovementTechnician(movement.id, alex, { trx, actorId: sam });
    expect(await bells('truck-restock:')).toEqual([]);
  });

  test('a truck whose amount cannot be told, counted first after a driver left: their stock stays in the total', async () => {
    await start();
    await moveOver(48);
    await insert('product_inventory_movements', { product_id: product, technician_id: sam, movement_type: 'damaged_lost', quantity: 1, unit: 'each', stock_before: 148, stock_after: 148, created_at: trx.raw("clock_timestamp() + interval '2 milliseconds'") });
    await new Promise((done) => { setTimeout(done, 5); });
    const joe = await technician('Joe Sample', '2026-03-01');
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: joe });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect(await total()).toBe(148);
    await adjust({ technicianId: joe, movementType: 'correction', setTotal: 48 });
    expect(await total()).toBe(148);
  });

  test('a delivery in a unit that does not convert still blocks the count', async () => {
    await start();
    await insert('product_inventory_movements', { product_id: product, movement_type: 'restock', quantity: 2, unit: 'each', stock_before: 148, stock_after: 148, created_at: trx.raw('clock_timestamp()') });
    await expect(adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 })).rejects.toMatchObject({ code: 'restock_needs_truck' });
    await trx('products_catalog').where({ id: product }).update({ active: false }); // archived, with stock left: still asked
    await expect(adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 })).rejects.toMatchObject({ code: 'restock_needs_truck' });
  });

  test("a count that cannot reach the total yet does not stop an earlier visit's use coming off it", async () => {
    await start();
    await insert('product_inventory_movements', { product_id: product, technician_id: alex, movement_type: 'damaged_lost', quantity: 1, unit: 'each', stock_before: 148, stock_after: 148, created_at: trx.raw("clock_timestamp() + interval '5 milliseconds'") });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect(await total()).toBe(148); // Alex's amount cannot be told
    // Sent twice it is one count, and a form still in the old unit is refused.
    const draft = { technicianId: sam, movementType: 'correction', setTotal: 100 };
    const [first, again] = [await adjust(draft, { idempotencyKey: 'draft-00000001' }), await adjust(draft, { idempotencyKey: 'draft-00000001' })];
    expect([again.replayed, again.movement.id]).toEqual([true, first.movement.id]);
    await expect(adjust({ ...draft, unit: 'gal' })).rejects.toMatchObject({ statusCode: 400 });
    await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: -5 });
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 });
    expect(await total()).toBe(-5); // still below zero, with its alert
    await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: 148 });
    await visit(sam, 10, { arrived: new Date(Date.now() - 3600000) });
    expect(await total()).toBe(138);
    await adjust({ technicianId: alex, movementType: 'correction', setTotal: 40 });
    expect([await amounts(), await total()]).toEqual([[40, 100, 0, 0], 140]);
  });

  test('Ask Waves cannot set one number for the whole company, and the first count of a new product is not lost', async () => {
    await start();
    const count = { movementType: 'correction', setTotal: 20, unit: 'fl_oz' };
    await expect(operations.previewStockAdjustment(product, count, { source: 'intelligence_bar_adjust_stock' })).rejects.toMatchObject({ code: 'count_a_truck' });
    await expect(operations.adjustStock(product, count, { trx, source: 'intelligence_bar_adjust_stock' })).rejects.toMatchObject({ code: 'count_a_truck' });
    for (const change of [{ movementType: 'damaged_lost', quantity: 5 }, { movementType: 'correction', quantity: -5 }]) {
      await expect(operations.adjustStock(product, { ...change, unit: 'fl_oz' }, { trx, source: 'intelligence_bar_adjust_stock' })).rejects.toMatchObject({ code: 'count_a_truck' });
    }
    expect(await total()).toBe(148);
    // Traps a visit puts back are not the office's change: closing out never waits on a truck.
    await operations.adjustStock(product, { movementType: 'correction', quantity: 2, unit: 'fl_oz' }, { trx, source: TRAPS_RETURNED_SOURCE });
    // Nor is undoing a delivery that was logged by mistake.
    const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 7 }, { trx, source: 'inventory_agent' });
    await operations.adjustStock(product, { movementType: 'correction', quantity: -7 }, { trx, source: 'inventory_agent_undo', extraMetadata: { undoOfMovementId: movement.id } });
    expect([await total(), (await read()).waiting]).toEqual([150, 0]);
    product = await newProduct(null);
    await recordTruckCount({ technicianId: sam, truckId: samTruck, productId: product, quantity: 6, unit: 'fl oz', actor: { id: sam, role: 'technician' } }, trx);
    expect((await stockOnTrucks([{ id: samTruck, technicianId: sam }], trx))[sam]).toContainEqual(expect.objectContaining({ productId: product, amount: 6 }));
    expect(await bells('truck-count:')).toHaveLength(1);
  });

  test('stock that names nobody asks which truck, and blocks a count until it is answered', async () => {
    await start();
    const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 78 }, { trx, source: 'siteone_invoice' });
    expect([await amounts(), await total()]).toEqual([[0, 148, 78, 0], 226]);
    expect((await bells('truck-restock:')).map(({ id }) => id)).toEqual([movement.id]);
    await expect(adjust({ technicianId: sam, movementType: 'correction', setTotal: 226 })).rejects.toMatchObject({ statusCode: 409, code: 'restock_needs_truck' });
    await operations.attributeMovementTechnician(movement.id, alex, { trx, actorId: sam });
    expect(await amounts()).toEqual([78, 148, 0, 0]);
    expect(await bells('truck-restock:')).toEqual([]);
  });

  test("a technician's own count changes no company stock, and the office is asked to look", async () => {
    await start();
    await recordTruckCount({ technicianId: sam, truckId: samTruck, productId: product, quantity: 140, unit: 'fl oz', actor: { id: sam, role: 'technician' } }, trx);
    expect([await amounts(), await total()]).toEqual([[0, 140, 0, 8], 148]);
    expect((await bells('truck-count:')).map(({ spec }) => spec.why)).toEqual(['The trucks add up to 8 fl oz less than the total.']);
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 140 });
    expect([await amounts(), await total()]).toEqual([[0, 140, 0, 0], 140]);
    expect(await bells('truck-count:')).toEqual([]);
  });

  test('using more than the truck held shows none left and asks for a count, and the total stays right', async () => {
    await start();
    await visit(alex, 5);
    const { trucks } = await read();
    expect(trucks.map(({ amount, countIt }) => [amount, countIt])).toEqual([[0, true], [148, false]]);
    expect([await amounts(), await total()]).toEqual([[-5, 148, 0, 0], 143]);
    expect((await bells('truck-count:')).map(({ spec }) => spec.why)).toEqual(['Alex used more than that truck held.']);
  });

  test('a repeat send of one draft changes nothing, and the same draft for another truck is refused', async () => {
    await start();
    const once = { idempotencyKey: 'draft-key-1' };
    await moveOver(20, once);
    expect(await moveOver(20, once)).toMatchObject({ replayed: true });
    const count = { idempotencyKey: 'draft-key-2' };
    await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 }, count);
    expect(await adjust({ technicianId: sam, movementType: 'correction', setTotal: 100 }, count)).toMatchObject({ replayed: true });
    await expect(adjust({ technicianId: alex, movementType: 'correction', setTotal: 100 }, count)).rejects.toMatchObject({ statusCode: 409 });
    expect([await amounts(), await total()]).toEqual([[20, 100, 0, 0], 120]);
  });

  test('a product first stocked after the start, and one whose units do not convert', async () => {
    await start();
    product = await newProduct(null);
    await adjust({ technicianId: alex, movementType: 'restock', quantity: 10 });
    expect([await amounts(), await total()]).toEqual([[10, 0, 0, 0], 10]);
    await trx('products_catalog').where({ id: product }).update({ inventory_unit: 'each' });
    expect((await read()).trucks.map(({ amount, countIt }) => [amount, countIt])).toEqual([[null, true], [0, false]]);
    expect(await bells('truck-count:')).toHaveLength(1);
  });

  describe('over the network', () => {
    let server; let base;
    beforeAll(async () => {
      const app = require('express')();
      app.use(require('express').json());
      app.use('/inventory', require('../routes/admin-inventory'));
      server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
      base = `http://127.0.0.1:${server.address().port}/inventory`;
    });
    afterAll(() => new Promise((resolve) => { server.close(resolve); }));
    const as = (role, id) => Object.assign(mockUser, { role, id });
    const listed = async () => (await (await fetch(`${base}?search=${encodeURIComponent((await row()).name)}`)).json()).products[0];
    const post = (path, body) => fetch(`${base}/${product}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    test('a delivery still waiting for its truck stays in the history, however old', async () => {
      await start();
      as('admin', sam);
      const { movement } = await operations.adjustStock(product, { movementType: 'restock', quantity: 5 }, { trx, source: 'siteone_invoice' });
      for (let i = 0; i < 3; i += 1) await adjust({ technicianId: sam, movementType: 'restock', quantity: 1 });
      const history = async () => (await (await fetch(`${base}/${product}/movements?limit=2`)).json()).movements.map(({ id }) => id);
      expect(await history()).toEqual([expect.any(String), expect.any(String), movement.id]);
      const refused = await post('adjust', { technicianId: sam, movementType: 'correction', setTotal: 100, unit: 'fl oz' });
      expect([refused.status, (await refused.json()).code]).toEqual([409, 'restock_needs_truck']);
      await operations.attributeMovementTechnician(movement.id, sam, { trx, actorId: sam });
      expect(await history()).toHaveLength(2);
    });

    test('no form can set one number for the whole company while the stock is split', async () => {
      as('admin', sam);
      await start();
      const send = (method, path, body) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      for (const inventoryOnHand of [20, 0]) {
        expect((await send('PUT', `/${product}`, { inventoryOnHand, inventoryOnHandBefore: 148 })).status).toBe(409);
        expect((await send('POST', '', { name: `Sample ${randomUUID()}`, inventoryOnHand, inventoryUnit: 'fl_oz' })).status).toBe(409);
      }
      expect((await send('PUT', `/${product}`, { lowStockThreshold: 9 })).status).toBe(200);
      expect(await total()).toBe(148);
    });

    test('the office sees every truck; a technician is sent none of them and can change no stock', async () => {
      await start();
      await moveOver(48);
      as('admin', sam);
      expect((await listed()).truckStock.trucks.map(({ name, amount }) => [name, amount])).toEqual([['Alex', 48], ['Sam', 100]]);
      expect((await post('adjust', { technicianId: alex, movementType: 'correction', setTotal: 40, unit: 'fl oz' })).status).toBe(200);
      as('technician', alex);
      expect(await listed()).not.toHaveProperty('truckStock');
      expect((await post('adjust', { technicianId: alex, movementType: 'restock', quantity: 5 })).status).toBe(403);
      expect((await post('tech-transfer', { fromTechnicianId: sam, toTechnicianId: alex, quantity: 5 })).status).toBe(403);
      expect([await amounts(), await total()]).toEqual([[40, 100, 0, 0], 140]);
    });
  });

  test.each([
    ['no truck on a restock', 409, () => adjust({ movementType: 'restock', quantity: 5 })],
    ['a truck that is not in use', 409, () => adjust({ technicianId: randomUUID(), movementType: 'restock', quantity: 5 })],
    ['a move from nobody', 409, () => split.moveBetweenTrucks(product, { toTechnicianId: alex, quantity: 5 })],
    ['a count below zero', 400, () => adjust({ technicianId: sam, movementType: 'correction', setTotal: -1 })],
  ])('refuses %s and changes nothing', async (_, statusCode, change) => {
    await start();
    await expect(change()).rejects.toMatchObject({ statusCode });
    expect([await amounts(), await total()]).toEqual([[0, 148, 0, 0], 148]);
  });
});
