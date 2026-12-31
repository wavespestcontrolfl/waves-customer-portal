'use strict';
// Low limits per truck, a technician's own amounts, and the Monday list from each truck, on a real database (rolled back).
// Every name is synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockHeld = { trx: null, outlook: new Map(), whileReading: null };
jest.mock('../models/db', () => {
  const target = (...args) => mockHeld.trx(...args);
  return new Proxy(target, { get: (_, key) => { const value = mockHeld.trx[key]; return typeof value === 'function' ? value.bind(mockHeld.trx) : value; } });
});
// The booked-visit read is an hourly snapshot (stock-outlook.js); here it is set by each test, or built on the spot.
jest.mock('../services/procurement/stock-outlook', () => ({ ...jest.requireActual('../services/procurement/stock-outlook'), currentStockOutlook: async () => { await mockHeld.whileReading?.(); return mockHeld.outlook; }, stockOutlookOnceRead: async () => mockHeld.outlook }));
const mockUser = {};
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technicianId: mockUser.id, techRole: mockUser.role, technician: { id: mockUser.id, role: mockUser.role }, user: { id: mockUser.id, role: mockUser.role } }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res, next) => (mockUser.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const { startTrucks, moveBetweenTrucks } = require('../services/truck-split-changes');
const { recordTruckCount } = require('../services/truck-stock');
const { splitWithMarks } = require('../services/truck-limits');
const { KINDS } = require('../services/attention-bell-kinds');
const { buildStockOutlook } = require('../services/procurement/stock-outlook');
const { buildWeeklyBuyList, weekBounds } = require('../services/procurement/weekly-buy-list');
const { wholeOf, detailFor } = require('../services/procurement/weekly-buy-alert');
const { forecastForTechnician } = require('../services/waveguard-inventory-forecast');

jest.setTimeout(60000);

postgres('each truck on its own', () => {
  let database; let trx; let sam; let alex; let alexTruck; let product; let server; let base;
  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const technician = (name, created_at) => insert('technicians', { name, email: `${randomUUID()}@example.invalid`, role: 'technician', active: true, employment_status: 'active', created_at });
  const row = () => trx('products_catalog').where({ id: product }).first();
  const marks = async () => (await splitWithMarks([await row()])).get(product).trucks;
  const booked = (need) => { mockHeld.outlook = new Map([[product, { unit: 'fl_oz', byTechnician: need }]]); };
  const as = (role, id) => Object.assign(mockUser, { role, id });
  const get = async (path) => (await fetch(`${base}${path}`)).json();
  const put = (body) => fetch(`${base}/${product}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
    const app = require('express')();
    app.use(require('express').json());
    app.use('/inventory', require('../routes/admin-inventory'));
    server = await new Promise((resolve) => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
    base = `http://127.0.0.1:${server.address().port}/inventory`;
  });
  beforeEach(async () => {
    trx = await database.transaction();
    Object.assign(mockHeld, { trx, outlook: new Map() });
    await trx('equipment').where({ category: 'vehicle' }).update({ assigned_to: null });
    [sam, alex] = [await technician('Sam Sample', '2026-01-01'), await technician('Alex Sample', '2026-02-01')];
    await insert('equipment', { name: 'Truck A', category: 'vehicle', status: 'active', assigned_to: sam });
    alexTruck = await insert('equipment', { name: 'Truck B', category: 'vehicle', status: 'active', assigned_to: null });
    // One a visit always leaves one of, so the Monday list has a need nobody has to plan.
    product = await insert('products_catalog', { name: `Sample Sign ${randomUUID()}`, active: true, tech_selectable: true, inventory_unit: 'fl_oz', inventory_on_hand: 148, low_stock_threshold: 82,
      per_completion_usage: 10, per_completion_service_lines: null, container_size: '78 fl oz' });
  });
  afterEach(() => { mockHeld.whileReading = null; return trx.rollback(); });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });
  const start = async (moved = 18) => {
    await trx('equipment').where({ id: alexTruck }).update({ assigned_to: alex });
    await startTrucks(trx);
    if (moved) await moveBetweenTrucks(product, { fromTechnicianId: sam, toTechnicianId: alex, quantity: moved }, { actorId: sam });
  };

  test("a truck is low by its own booked visits, never by the company's mark", async () => {
    await start();
    expect((await marks()).map(({ low, lowAt }) => [low, lowAt])).toEqual([[false, null], [false, null]]);
    booked({ [sam]: { need: 60, held: 130 }, [alex]: { need: 48, held: 18 } });
    expect((await marks()).map(({ name, low, lowAt }) => [name, low, lowAt])).toEqual([['Sam', false, 60], ['Alex', true, 48]]);
  });

  test('a small need is not rounded up into a low truck', async () => {
    await start();
    booked({ [sam]: { need: 1.1, held: 130 }, [alex]: { need: 17.9991, held: 18 } });
    expect((await marks()).map(({ low, lowAt }) => [low, lowAt])).toEqual([[false, 1.1], [false, 17.9991]]);
  });

  test('a product the company keeps no count of is not counted on a truck either, never out', async () => {
    await start(0);
    const { withOwnStock } = require('../services/truck-limits');
    const uncounted = [{ inventory_unit: null, inventory_on_hand: null }, { inventory_unit: 'fl_oz', inventory_on_hand: null }];
    for (const over of uncounted) {
      const id = await insert('products_catalog', { name: `Sample ${randomUUID()}`, active: true, ...over });
      const [mine] = await withOwnStock(alex, [await trx('products_catalog').where({ id }).first()], trx);
      expect(mine.inventory_on_hand).toBeNull();
      mockHeld.outlook = new Map([[id, { unit: 'fl_oz', byTechnician: { [alex]: { need: 5, held: 0 } } }]]);
      expect((await splitWithMarks([await trx('products_catalog').where({ id }).first()])).get(id).trucks.map(({ low }) => low)).toEqual([false, false]);
    }
    expect((await withOwnStock(alex, [await row()], trx))[0].inventory_on_hand).toBe(0);
    await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: null });
    expect((await withOwnStock(alex, [await row()], trx))[0].inventory_on_hand).toBeNull();
    await recordTruckCount({ technicianId: alex, truckId: alexTruck, productId: product, quantity: 0, unit: 'fl_oz', actor: { id: alex, role: 'technician' } }, trx);
    expect((await withOwnStock(alex, [await row()], trx))[0].inventory_on_hand).toBe(0); // counted there: none
  });

  test("an empty truck reads low in the close-out picker while the company still has some", async () => {
    await start(0);
    const { withStockSigns } = require('../services/truck-limits');
    const signs = async (id) => (await withStockSigns(id, [await row()], trx)).map((r) => [r.inventory_on_hand, r.low_stock_threshold])[0];
    expect(await signs(alex)).toEqual([0.0001, 0.0001]);
    expect(await signs(sam)).toEqual([148, 0]);
  });

  test('a visit finished since the visits were read does not make its truck low', async () => {
    await start(40);
    booked({ [alex]: { need: 30, held: 40 } });
    await insert('product_inventory_movements', { product_id: product, technician_id: alex, movement_type: 'usage', quantity: 15, unit: 'fl_oz', created_at: trx.raw('clock_timestamp()') });
    expect((await marks())[1]).toMatchObject({ amount: 25, low: false });
    const [mine] = await require('../services/truck-limits').withOwnStock(alex, [await row()], trx);
    expect(mine).toMatchObject({ inventory_on_hand: 25, low_stock_threshold: null }); // the cards judge low by these two
  });

  test('a stock unit changed since the visits were read does not hide a low truck', async () => {
    await start(64);
    await trx('products_catalog').where({ id: product }).update({ inventory_unit: 'gal', inventory_on_hand: 148 / 128 });
    mockHeld.outlook = new Map([[product, { unit: 'fl_oz', byTechnician: { [alex]: { need: 128, held: 64 } } }]]);
    expect((await marks())[1]).toMatchObject({ amount: 0.5, lowAt: 1, low: true });
    await trx('truck_stock_limits').insert({ technician_id: alex, product_id: product, low_at: 0, unit: 'fl_oz' });
    expect((await marks())[1]).toMatchObject({ amount: 0.5, typedLowAt: 0, lowAt: 0, low: false }); // zero, as the office typed it
    // Compared at the four decimals an amount is kept to.
    await trx('truck_stock_limits').where({ product_id: product }).update({ low_at: 64.003 });
    expect((await marks())[1]).toMatchObject({ amount: 0.5, lowAt: 0.5, low: true });
    await trx('truck_stock_limits').where({ product_id: product }).update({ low_at: 63.997 });
    expect((await marks())[1]).toMatchObject({ amount: 0.5, lowAt: 0.5, low: true });
  });

  test('the office types a mark over the suggested one, and clears it again', async () => {
    await start();
    as('admin', sam);
    booked({ [alex]: { need: 48, held: 18 } });
    expect((await put({ truckLimits: [{ technicianId: alex, lowAt: 10 }] })).status).toBe(200);
    expect((await marks())[1]).toMatchObject({ typedLowAt: 10, suggestedLowAt: 48, lowAt: 10, low: false });
    for (const mark of [{ technicianId: alex }, null, ...['', true, 1e8].map((lowAt) => ({ technicianId: alex, lowAt }))]) expect((await put({ truckLimits: [mark] })).status).toBe(400);
    expect((await marks())[1]).toMatchObject({ typedLowAt: 10 });
    expect((await put({ truckLimits: [{ technicianId: alex, lowAt: null }] })).status).toBe(200);
    expect((await marks())[1]).toMatchObject({ typedLowAt: null, lowAt: 48, low: true });
    expect((await put({ truckLimits: [{ technicianId: alex, lowAt: -1 }] })).status).toBe(400);
    expect((await put({ truckLimits: [{ technicianId: randomUUID(), lowAt: 1 }] })).status).toBe(400);
    as('technician', alex);
    expect((await put({ truckLimits: [{ technicianId: alex, lowAt: 1 }] })).status).toBe(403);
  });

  test('the low-stock bell rings for a low truck, and once when the whole company is low', async () => {
    await start();
    booked({ [alex]: { need: 48, held: 18 } });
    const bells = async () => (await KINDS.find(({ prefix }) => prefix === 'stock-low:').load()).filter(({ id }) => id.startsWith(product)).map(({ id, spec }) => [id, spec.why]);
    expect(await bells()).toEqual([[`${product}:${alex}`, '18 fl oz left, low at 48 fl oz.']]);
    await trx('products_catalog').where({ id: product }).update({ low_stock_threshold: 200 });
    expect((await bells()).map(([id]) => id)).toEqual([product]);
  });

  test("a technician is sent their own truck's amount everywhere, never the company's or the other truck's", async () => {
    await start();
    booked({ [sam]: { need: 60, held: 130 }, [alex]: { need: 48, held: 18 } });
    await trx('product_inventory_movements').insert(['restock', 'restock', 'usage'].map((movement_type) => ({ product_id: product, technician_id: null, movement_type, quantity: 1, unit: 'fl_oz', created_at: new Date(Date.now() - 86400000) })));
    const name = encodeURIComponent((await row()).name);
    const seen = async () => {
      const found = [
        (await get(`/order-catalog?search=${name}`)).products, (await get('/restock-requests?includeUsual=1')).usual, (await get(`?search=${name}`)).products,
      ].map((list) => list.find(({ id }) => id === product));
      return found.map(({ inventoryOnHand, low, lowStock }) => [inventoryOnHand, low ?? lowStock]);
    };
    as('technician', alex);
    expect(await seen()).toEqual([[18, true], [18, true], [18, true]]);
    as('technician', sam);
    expect(await seen()).toEqual([[130, false], [130, false], [130, false]]);
    as('technician', await technician('No Truck', '2026-03-01'));
    expect(await seen()).toEqual([[null, false], [null, false], [null, false]]);
    as('admin', sam);
    expect(await seen()).toEqual([[148, false], [148, false], [148, false]].map(([amount]) => [amount, false]));
  });

  test("a technician's own request says what is on their truck, never the company's stock", async () => {
    await start();
    await insert('product_restock_requests', { product_id: product, status: 'open', current_stock: 148, target_stock: 200, created_by: alex });
    const request = async () => (await get('/restock-requests')).requests.find(({ productId }) => productId === product);
    as('technician', alex);
    expect(await request()).toMatchObject({ liveStock: 18, currentStock: null, targetStock: null });
    as('admin', sam);
    expect(await request()).toMatchObject({ liveStock: 148, currentStock: 148, targetStock: 200 });
  });

  test('a truck can be low on a product the company has no total for', async () => {
    await start();
    await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: null });
    booked({ [alex]: { need: 48, held: 18 } });
    as('technician', alex);
    expect((await get(`?stock=low&search=${encodeURIComponent((await row()).name)}`)).products).toHaveLength(1);
  });

  test('a limit typed in a stock unit that has changed since is refused', async () => {
    await start();
    as('admin', sam);
    expect((await put({ truckLimits: [{ technicianId: alex, lowAt: 32 }], expectedInventoryUnit: 'gal' })).status).toBe(409);
    expect((await marks())[1].typedLowAt).toBeNull();
  });

  test("a technician's forecast keeps their own amounts that do not convert", async () => {
    await start();
    const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const visit = (technician_id) => insert('scheduled_services', { customer_id, technician_id, service_type: 'Lawn Care', scheduled_date: weekBounds().fromDate, status: 'confirmed' });
    const [mine, theirs] = [await visit(alex), await visit(sam)];
    const odd = (serviceId, amount) => ({ serviceId, amount, unit: 'lb', inventoryAmount: null });
    const { products: [line] } = await forecastForTechnician({ products: [{ productId: product, productName: 'Sample', appointments: [], mismatchAppointments: [odd(mine, 3), odd(theirs, 5)] }], errors: [], skippedNonProgram: [] },
      { technicianId: alex }, trx);
    expect(line).toMatchObject({ onHand: 18, unconvertedDemand: 3, unitMismatchCount: 1, conversionConfidence: 'needs_review' });
    // 18 on the truck and 10 booked: enough, though the suggested mark is those same 10. A mark the office typed is kept back.
    booked({ [alex]: { need: 10, held: 18 } });
    const enough = async () => (await forecastForTechnician({ products: [{ productId: product, productName: 'Sample', appointments: [{ serviceId: mine, scheduledDate: weekBounds().fromDate, inventoryAmount: 10, conversionConfidence: 'exact_unit' }], mismatchAppointments: [] }], errors: [], skippedNonProgram: [] }, { technicianId: alex }, trx)).products[0];
    expect(await enough()).toMatchObject({ onHand: 18, status: 'ok', projectedRemaining: 8 });
    await trx('truck_stock_limits').insert({ technician_id: alex, product_id: product, low_at: 9, unit: 'fl_oz' });
    expect(await enough()).toMatchObject({ status: 'warning', lowStockThreshold: 9, targetStock: 19 });
    // Reassigned while the stock is read: the visit is no longer theirs to see.
    mockHeld.whileReading = () => trx('scheduled_services').where({ id: mine }).update({ technician_id: sam });
    const late = await forecastForTechnician({ products: [{ productId: product, productName: 'Sample', appointments: [], mismatchAppointments: [odd(mine, 3)] }], errors: [], skippedNonProgram: [] }, { technicianId: alex }, trx);
    expect(late.products).toEqual([]);
  });

  test("a technician's job card, Ask Waves and truck cards read their own truck", async () => {
    const { buildJobCard } = require('../services/job-card');
    const { executeTechTool } = require('../services/intelligence-bar/tech-tools');
    const { buildTruckCardsPayload } = require('../services/truck-cards-data');
    await trx('products_catalog').where('active', true).whereNotNull('inventory_unit').whereNot({ id: product }).update({ inventory_on_hand: 50 });
    const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const visit = (technician_id) => insert('scheduled_services', { customer_id, technician_id, service_type: 'General Pest Control', service_key_snapshot: 'pest_general_quarterly', scheduled_date: weekBounds().fromDate, status: 'confirmed' });
    const [samVisit, alexVisit] = [await visit(sam), await visit(alex)];
    const onCard = async (id) => {
      const { products } = await buildJobCard(id, { dbh: trx, deps: { getHourly: async () => null, recordSprayRainShadow: async () => {} } });
      return [...new Set(products.filter(({ onHandUnit }) => onHandUnit).map(({ onHand }) => onHand))];
    };
    const { name } = await row();
    const askWaves = async (techId, techRole) => (await executeTechTool('get_product_info', { product_name: name }, { techId, techRole })).on_hand;
    expect([await onCard(samVisit), await onCard(alexVisit), await askWaves(alex, 'technician')]).toEqual([[50], [50], '148 fl oz']);
    await start();
    expect([await onCard(samVisit), await onCard(alexVisit)]).toEqual([[50], [0]]);
    expect([await askWaves(sam, 'technician'), await askWaves(alex, 'technician'), await askWaves(sam, 'admin')]).toEqual(['130 fl oz', '18 fl oz', '148 fl oz']);
    expect((await buildTruckCardsPayload({ technicianId: alex })).counts.inStock).toBe(1);
    expect((await buildTruckCardsPayload()).counts.inStock).toBeGreaterThan(1);
  });

  test('the backup product is picked by what is on the truck', async () => {
    const { buildJobCard } = require('../services/job-card');
    const ids = {};
    for (const name of ['Gentrol IGR', 'Tekko Pro IGR']) {
      const known = await trx('products_catalog').where({ name }).first('id');
      const counted = { active: true, tech_selectable: true, inventory_unit: 'fl_oz', inventory_on_hand: 50 };
      ids[name] = known ? known.id : await insert('products_catalog', { name, ...counted });
      await trx('products_catalog').where({ id: ids[name] }).update(counted);
    }
    const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const id = await insert('scheduled_services', { customer_id, technician_id: alex, service_type: 'German Cockroach Cleanout', service_key_snapshot: 'german_roach', scheduled_date: weekBounds().fromDate, status: 'confirmed' });
    const selected = async () => {
      const { products } = await buildJobCard(id, { dbh: trx, deps: { getHourly: async () => null, recordSprayRainShadow: async () => {} } });
      return Object.keys(ids).filter((name) => products.some((product) => product.id === ids[name] && product.selected !== false && product.role !== 'conditional'));
    };
    expect(await selected()).toEqual(['Gentrol IGR']);
    await start();
    await moveBetweenTrucks(ids['Tekko Pro IGR'], { fromTechnicianId: sam, toTechnicianId: alex, quantity: 20 }, { actorId: sam });
    expect(await selected()).toEqual(['Tekko Pro IGR']);
    // The close-out form opens on the one the card names.
    const { resolveCompletionProductDefaults } = require('../services/completion-product-defaults');
    const opened = (await resolveCompletionProductDefaults({ db: trx, serviceId: id })).products.map((opens) => opens.id);
    expect(opened).toContain(ids['Tekko Pro IGR']);
    expect(opened).not.toContain(ids['Gentrol IGR']);
  });

  test("a lawn plan's short product names no company amount once there are two trucks", async () => {
    const { resolveVisitProducts } = require('../services/job-card');
    const block = { code: 'inventory_insufficient_stock', productId: product, productName: 'Sample', message: 'Sample requires 200 fl oz, but only 148 fl oz is on hand.' };
    const buildPlan = async () => ({ propertyGate: { blocks: [block] }, mixCalculator: { items: [] } });
    const said = async () => (await resolveVisitProducts({ facts: { serviceId: randomUUID(), isLawn: true, facts: {} }, protocols: {}, catalog: [], dbh: trx, deps: { buildPlan } })).blocks;
    expect(await said()).toEqual([{ code: block.code, message: block.message, productId: product }]);
    await start();
    expect(await said()).toEqual([{ code: block.code, message: 'Sample: not enough on hand for this visit.', productId: product }]);
  });

  test("a technician's forecast reads their own visits alone, before the limit", async () => {
    const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid`, waveguard_tier: 'Gold' });
    const lawn = (technician_id, window_start) => insert('scheduled_services', { customer_id, technician_id, service_type: 'Lawn Care', scheduled_date: weekBounds().fromDate, window_start, status: 'confirmed' });
    await lawn(alex, '15:00');
    await lawn(sam, '08:00');
    await start();
    const visits = async () => (await get('/waveguard-forecast?days=7')).forecast.serviceCount;
    as('admin', sam);
    const all = await visits();
    as('technician', alex);
    expect(all).toBeGreaterThan(1);
    expect(await visits()).toBe(1);
    await trx('scheduled_services').where({ technician_id: alex }).update({ status: 'skipped' }); // not theirs to do, so it takes no place
    expect(await visits()).toBe(0);
  });

  test("the close-out picker goes by the technician's own truck, and holds only what the company has none of", async () => {
    const dispatch = require('express')().use('/dispatch', require('../routes/admin-dispatch'));
    const listening = await new Promise((resolve) => { const on = dispatch.listen(0, '127.0.0.1', () => resolve(on)); });
    const picker = async () => {
      const { products } = await (await fetch(`http://127.0.0.1:${listening.address().port}/dispatch/products/catalog`)).json();
      const { inventory_on_hand: onHand, low_stock_threshold: low } = products.find(({ id }) => id === product);
      return [Number(onHand), Number(low)];
    };
    try {
      as('technician', alex);
      expect(await picker()).toEqual([148, 82]);
      await start();
      booked({ [alex]: { need: 48, held: 18 } });
      expect(await picker()).toEqual([18, 18]);
      as('technician', sam);
      expect(await picker()).toEqual([130, 0]);
      as('technician', await technician('No Truck', '2026-03-01'));
      expect(await picker()).toEqual([0.0001, 0]);
      const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
      const visit = await insert('scheduled_services', { customer_id, technician_id: alex, service_type: 'General Pest Control', service_key_snapshot: 'pest_general_quarterly', scheduled_date: weekBounds().fromDate, status: 'confirmed' });
      as('technician', alex);
      const sheet = await fetch(`http://127.0.0.1:${listening.address().port}/dispatch/${visit}/pest-recap/context`);
      expect(sheet.status).toBe(200);
      const { inventory_on_hand: signs, low_stock_threshold: low } = (await sheet.json()).products.find(({ id }) => id === product);
      expect([signs, low]).toEqual([18, 18]);
      // Reassigned while the stock is read: the customer's messages stay back.
      jest.spyOn(require('../services/closeout-handoff'), 'handoffContextField').mockResolvedValue({ customerMessages: [{ body: 'Sample' }] });
      const messages = async () => (await (await fetch(`http://127.0.0.1:${listening.address().port}/dispatch/${visit}/pest-recap/context`)).json()).customerMessages;
      expect(await messages()).toHaveLength(1);
      mockHeld.whileReading = () => trx('scheduled_services').where({ id: visit }).update({ technician_id: sam });
      expect(await messages()).toBeUndefined();
      jest.restoreAllMocks();
      as('admin', sam);
      expect(await picker()).toEqual([148, 82]);
    } finally { await new Promise((resolve) => { listening.close(resolve); }); }
  });

  test('Low Stock lists and counts what is low on their truck', async () => {
    await start();
    booked({ [alex]: { need: 48, held: 18 } });
    const name = encodeURIComponent((await row()).name);
    as('technician', alex);
    expect((await get(`?stock=low&search=${name}`)).products).toHaveLength(1);
    const alexLow = (await get('/stats')).products.lowStock;
    as('admin', sam);
    expect((await get(`?stock=low&search=${name}`)).products).toHaveLength(1);
    const officeLow = (await get('/stats')).products.lowStock;
    booked({});
    expect(officeLow - (await get('/stats')).products.lowStock).toBe(1);
    booked({ [alex]: { need: 48, held: 18 } });
    as('technician', sam);
    expect((await get(`?stock=low&search=${name}`)).products).toEqual([]);
    await trx('products_catalog').where({ id: product }).update({ active: false });
    as('technician', alex);
    expect((await get(`?stock=in&search=${name}`)).products).toHaveLength(1); // no longer in use, and still on the truck
    expect((await get(`?stock=low&search=${name}`)).products).toEqual([]);
    await trx('products_catalog').where({ id: product }).update({ active: true });
    as('technician', sam);
    expect(alexLow - (await get('/stats')).products.lowStock).toBe(1);
  });

  describe('the Monday list', () => {
    const visits = async (technician_id, count) => {
      const customer_id = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
      for (let i = 0; i < count; i += 1) await insert('scheduled_services', { customer_id, technician_id, service_type: 'Pest Control', scheduled_date: weekBounds().fromDate, window_start: '09:00:00', status: 'confirmed' });
    };
    const list = async () => {
      const built = await buildWeeklyBuyList({ knex: trx });
      const part = (id) => built.technicians.find(({ technicianId }) => technicianId === id);
      const mine = (id) => part(id)?.items.find(({ productId }) => productId === product);
      return { part, mine, unassigned: built.unassigned.items.find(({ productId }) => productId === product) };
    };
    beforeEach(() => trx('scheduled_services').whereNotIn('status', ['completed', 'cancelled']).update({ status: 'cancelled' }));

    test("each list is checked against its own truck, and names what the other can spare", async () => {
      await start();
      await visits(sam, 6);
      await visits(alex, 5);
      const { part, mine } = await list();
      expect(mine(sam)).toBeUndefined();
      expect(part(sam).covered).toContainEqual(expect.objectContaining({ name: (await row()).name, needQty: 60, onHand: 130 }));
      expect(mine(alex)).toMatchObject({ needQty: 50, onHand: 18, shortQty: 32, truck: 'Alex', move: { from: 'Sam', spare: 70, quantity: 32 } });
      const built = await buildWeeklyBuyList({ knex: trx });
      const said = detailFor(wholeOf(built), built).split('\n').filter((line) => line.startsWith('For ') || (line.includes(mine(alex).name) && !line.startsWith('- ')));
      const under = Object.fromEntries([0, 2].map((i) => [said[i], said[i + 1].replace(mine(alex).name, 'Sign')])); // either may come first
      expect(under).toEqual({
        'For Sam Sample': 'Sign: nothing to buy (need 60 fl oz, on the truck 130 fl oz)',
        'For Alex Sample': 'Sign: buy about 32 fl oz, no pack or price on file (need 50 fl oz, on the truck 18 fl oz), or move 32 fl oz from Sam, who has 70 to spare',
      });
    });

    test('stock with no truck named yet covers a need once, and visits with no technician use what the trucks have over', async () => {
      await start();
      await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: 160 });
      await trx('product_inventory_movements').insert({ product_id: product, movement_type: 'restock', quantity: 12, unit: 'fl_oz', stock_before: 148, stock_after: 160, created_at: trx.raw('clock_timestamp()') });
      await visits(alex, 5);
      await visits(null, 14);
      const { mine, part, unassigned } = await list();
      expect(mine(alex)).toMatchObject({ shortQty: 20 });
      const { suggestedItems, noteOf } = require('../services/procurement/order-cart');
      expect(noteOf(suggestedItems([part(alex)]).find(({ productId }) => productId === product))).toBe("18 fl oz left on Alex's truck, booked visits need 50 fl oz");
      expect(mine(alex).move).toBeUndefined();
      expect(unassigned).toMatchObject({ needQty: 140, onHand: 130, shortQty: 10 });
      const [both] = suggestedItems([part(alex), { items: [unassigned] }]).filter(({ productId }) => productId === product);
      expect(noteOf(both)).toBe('160 fl oz left, booked visits need 190 fl oz');
    });

    test('the cart says the whole need of visits with no technician, what no truck was named for included', async () => {
      await start();
      await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: 160 });
      await trx('product_inventory_movements').insert({ product_id: product, movement_type: 'restock', quantity: 12, unit: 'fl_oz', stock_before: 148, stock_after: 160, created_at: trx.raw('clock_timestamp()') });
      await visits(null, 17);
      const { suggestedItems, noteOf } = require('../services/procurement/order-cart');
      const { unassigned } = await list();
      expect(unassigned).toMatchObject({ needQty: 170, onHand: 148, noTruck: 12, shortQty: 10 });
      expect(noteOf(suggestedItems([{ items: [unassigned] }])[0])).toBe('148 fl oz left, booked visits need 170 fl oz');
    });

    test('a delivery already counted on a truck, but not named yet, is not there twice', async () => {
      await start();
      await trx('products_catalog').where({ id: product }).update({ inventory_on_hand: 158 });
      await trx('product_inventory_movements').insert({ product_id: product, movement_type: 'restock', quantity: 10, unit: 'fl_oz', stock_before: 148, stock_after: 158, created_at: trx.raw('clock_timestamp()') });
      await recordTruckCount({ technicianId: alex, truckId: alexTruck, productId: product, quantity: 28, unit: 'fl_oz', actor: { id: alex, role: 'technician' } }, trx);
      await visits(alex, 4);
      expect((await list()).mine(alex)).toMatchObject({ needQty: 40, onHand: 28, shortQty: 12 });
    });

    test('what the other truck can spare is not called enough when it is not', async () => {
      await start();
      await visits(sam, 12);
      await visits(alex, 5);
      const { mine } = await list();
      expect(mine(alex)).toMatchObject({ shortQty: 32, move: { from: 'Sam', spare: 10, quantity: 10 } });
      const built = await buildWeeklyBuyList({ knex: trx });
      const said = detailFor(wholeOf(built), built);
      expect(said).toContain(', Sam has 10 fl oz to spare, which leaves 22 fl oz short');
      expect(said).not.toContain('or move 10 fl oz');
    });

    test('with one truck the list is the one company count it always was', async () => {
      await visits(sam, 6);
      await visits(alex, 12);
      const { mine, part } = await list();
      const [short] = [mine(sam), mine(alex)].filter(Boolean);
      expect(short).toMatchObject({ onHand: 148, shortQty: 32 });
      expect(short.truck).toBeUndefined();
      expect(part(sam).covered).toEqual([]);
    });

    test("the suggested mark is that technician's booked week", async () => {
      await start();
      await visits(sam, 6);
      await visits(alex, 5);
      mockHeld.outlook = await buildStockOutlook({ knex: trx });
      expect((await marks()).map(({ suggestedLowAt, low }) => [suggestedLowAt, low])).toEqual([[60, false], [50, true]]);
    });
  });
});
