'use strict';
// Stock per truck against a real database (rolled back). Every name is synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { stockOnTrucks, recordTruckCount } = require('../services/truck-stock');

jest.setTimeout(30000);

postgres('stock on trucks', () => {
  let database; let trx; let sam; let alex; let samTruck; let alexTruck; let product;
  const minutes = (n) => new Date(Date.now() + n * 60000);
  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const technician = (name) => insert('technicians', { name, email: `${randomUUID()}@example.invalid`, role: 'technician', active: true });
  const truck = (name, holder) => insert('equipment', { name, category: 'vehicle', status: 'active', assigned_to: holder });
  const move = (movement_type, quantity, over = {}) => insert('product_inventory_movements', {
    product_id: product, technician_id: sam, movement_type, quantity, unit: 'fl_oz', created_at: minutes(5), ...over });
  const count = (quantity, over = {}) => recordTruckCount({ technicianId: sam, truckId: samTruck, productId: product, quantity, unit: 'fl oz', actor: { id: sam, role: 'technician' }, ...over }, trx);
  const read = () => stockOnTrucks([{ id: samTruck, technicianId: sam }, { id: alexTruck, technicianId: alex }], trx);
  const amount = async (who = sam) => (await read())[who]?.[0]?.amount;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    [sam, alex] = [await technician('Sam Sample'), await technician('Alex Sample')];
    [samTruck, alexTruck] = [await truck('Truck A', sam), await truck('Truck B', alex)];
    product = await insert('products_catalog', { name: `Sample Product ${randomUUID()}`, active: true, inventory_unit: 'fl_oz', inventory_on_hand: 200 });
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  test('a count sets the truck and leaves the company total alone; nothing counted has no amount', async () => {
    expect(await read()).toEqual({});
    await count(40);
    expect(await read()).toEqual({ [sam]: [{ productId: product, name: expect.stringContaining('Sample Product'), amount: 40, unit: 'fl oz' }] });
    expect(Number((await trx('products_catalog').where({ id: product }).first()).inventory_on_hand)).toBe(200);
    const [row] = await trx('product_inventory_movements').where({ product_id: product });
    expect([Number(row.stock_before), Number(row.stock_after)]).toEqual([200, 200]);
    expect(await trx('audit_log').where({ action: 'inventory.truck_count' }).whereRaw("metadata->>'productId' = ?", [product])).toHaveLength(1);
    await count(0);
    expect(await amount()).toBe(0);
  });

  test("follows what that technician bought, used, lost and handed over, and nobody else's", async () => {
    await count(40);
    await count(10, { technicianId: alex, truckId: alexTruck });
    await move('restock', 78);
    await move('usage', 6);
    await move('damaged_lost', 2);
    await move('correction', 3); // put back after a visit
    await move('tech_transfer', 20, { technician_id: alex, metadata: { source: 'garage_transfer', fromTechnicianId: sam } });
    await move('restock', 500, { technician_id: null }); // to the garage
    await move('usage', 100, { created_at: minutes(-5) }); // before the count
    await move('correction', -90, { metadata: { source: 'owner_count' } }); // the company's shelf
    expect(await amount()).toBe(93);
    expect(await amount(alex)).toBe(30);
  });

  test('leaves out a visit done before the count and closed out after it, and a row that was undone', async () => {
    const customer = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const visit = (arrived) => insert('scheduled_services', { customer_id: customer, technician_id: sam, service_type: 'Lawn Care', scheduled_date: '2026-12-25', window_start: '09:00:00', status: 'completed', arrived_at: arrived });
    await count(40);
    await move('usage', 7, { scheduled_service_id: await visit(minutes(-60)) });
    await move('usage', 5, { scheduled_service_id: await visit(minutes(3)) });
    const undone = await move('restock', 78);
    await move('correction', -78, { created_at: minutes(6), metadata: { undoOfMovementId: undone } });
    expect(await amount()).toBe(35);
  });

  test('never goes below none, converts units, and gives no amount when they do not convert', async () => {
    await count(1);
    await move('usage', 9);
    expect(await amount()).toBe(0);
    await count(10);
    await move('restock', 1, { unit: 'gal' });
    expect(await amount()).toBe(129);
    await move('usage', 1, { unit: 'each' });
    expect(await amount()).toBeUndefined();
  });

  test('a count stays with its truck, not with the technician who changes trucks', async () => {
    await count(40);
    await trx('equipment').where({ id: samTruck }).update({ assigned_to: null });
    const other = await truck('Truck C', sam);
    expect(await stockOnTrucks([{ id: other, technicianId: sam }], trx)).toEqual({});
    // Counted on the old truck, saved after the office gave them another one.
    await expect(count(5)).rejects.toMatchObject({ status: 409, isOperational: true });
    expect(await stockOnTrucks([{ id: other, technicianId: sam }], trx)).toEqual({});
    await truck('Truck D', sam);
    await expect(count(5)).rejects.toMatchObject({ status: 409, isOperational: true });
  });

  test.each([
    ['no amount', { quantity: '5' }, 400], ['less than none', { quantity: -1 }, 400], ['another unit', { unit: 'lb' }, 409], ['no such product', { productId: randomUUID() }, 404],
  ])('refuses %s and saves nothing', async (_, over, status) => {
    await expect(count(5, over)).rejects.toMatchObject({ status });
    expect(await read()).toEqual({});
  });
});
