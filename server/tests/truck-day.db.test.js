'use strict';
// The Truck page's read against a real database (rolled back). Every name, address and point is synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');

jest.mock('../services/bouncie', () => ({ getVehicles: jest.fn(async () => []) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const bouncie = require('../services/bouncie');
const { truckDay, _test } = require('../services/truck-day');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(30000);

postgres('truck day', () => {
  const now = new Date();
  let database;
  let trx;
  let sam;
  let alex;

  const insert = async (table, row) => { const id = randomUUID(); await trx(table).insert({ id, ...row }); return id; };
  const technician = (name, imei) => insert('technicians', { name, email: `${randomUUID()}@example.invalid`, role: 'technician', active: true, bouncie_imei: imei });

  async function community({ accessKind = 'keypad' } = {}) {
    const name = `Sample Community ${randomUUID()}`;
    const [row] = await trx('neighborhoods').insert({
      name, county: 'Manatee', match_key: `manatee|${name.toLowerCase()}`, source: 'office', active: true, subdivision_names: JSON.stringify([]),
    }).returning('id');
    await trx('community_gates').insert({
      neighborhood_id: row.id, label: 'Main', entry_ok: true, exit_ok: true, status: 'verified', access_kind: accessKind, lat: 27.4, lng: -82.4, source: 'office',
    });
    return row.id;
  }

  async function visit(technicianId, { neighborhoodId = null, serviceType = 'Quarterly Pest Control Service', status = 'confirmed', date = etDateString(now) } = {}) {
    const customerId = await insert('customers', { first_name: 'Sample', last_name: 'Client', phone: '+12025550199', email: `${randomUUID()}@example.invalid` });
    const propertyId = await insert('customer_properties', {
      customer_id: customerId, label: 'Primary', occupancy_type: 'owner_occupied', is_primary: true, address_line1: '200 Synthetic Blvd', city: 'Bradenton', zip: '34211',
      active: true, address_key: randomUUID(), neighborhood_id: neighborhoodId, neighborhood_source: neighborhoodId ? 'office' : null,
    });
    const id = await insert('scheduled_services', {
      customer_id: customerId, property_id: propertyId, technician_id: technicianId, service_type: serviceType, scheduled_date: date, window_start: '09:00:00', status,
    });
    return { id, customerId, propertyId };
  }

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) throw new Error('Use an isolated local/CI database or labeled private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    sam = await technician('Sam Sample', '900000000000001');
    alex = await technician('Alex Sample', '900000000000002');
    _test.resetGas();
    process.env.BOUNCIE_CLIENT_ID = 'synthetic';
    process.env.BOUNCIE_CLIENT_SECRET = 'synthetic';
  });
  afterEach(async () => {
    await trx.rollback();
    delete process.env.BOUNCIE_CLIENT_ID;
    delete process.env.BOUNCIE_CLIENT_SECRET;
  });
  afterAll(() => database.destroy());

  test('the office reads every truck; a technician reads only their own truck, tools, gas and gate codes', async () => {
    const samTruck = await insert('equipment', { name: 'Truck A', category: 'vehicle', status: 'active', assigned_to: sam });
    await insert('equipment', { name: 'Truck B', category: 'vehicle', status: 'active', assigned_to: alex });
    await insert('equipment', { name: 'Sample tool', category: 'tool', status: 'active', assigned_vehicle_id: samTruck, kit_key: 'sample_tool' });
    await trx('equipment_checklists').where({ service_line: 'pest' }).delete();
    await trx('equipment_checklists').insert({ service_line: 'pest', service_type: 'Sample', checklist_items: JSON.stringify([{ items: [{ item: 'Sample ladder', kit_key: 'sample_ladder' }, { item: 'Sample tool', kit_key: 'sample_tool' }] }]) });
    const neighborhoodId = await community();
    const samVisit = await visit(sam, { neighborhoodId });
    const alexVisit = await visit(alex, { neighborhoodId });
    await visit(sam, { neighborhoodId, status: 'completed' });
    bouncie.getVehicles.mockResolvedValue([
      { imei: '900000000000001', fuelLevel: 22.4, lastUpdated: now.toISOString() },
      { imei: '900000000000002', fuelLevel: 61, lastUpdated: now.toISOString() },
    ]);

    const office = await truckDay({ conn: trx, now });
    const mine = office.trucks.filter((truck) => [sam, alex].includes(truck.technicianId));
    expect(mine).toEqual([
      { id: samTruck, name: 'Truck A', technicianId: sam, technicianName: 'Sam Sample', toolsListed: true, missingTools: [{ serviceId: samVisit.id, tools: ['Sample ladder'] }] },
      expect.objectContaining({ name: 'Truck B', technicianId: alex, toolsListed: false, missingTools: [] }),
    ]);
    expect(office.gas).toMatchObject({ [sam]: { percent: 22 }, [alex]: { percent: 61 } });
    expect(office.missingGateCodes).toEqual(expect.arrayContaining([samVisit.id, alexVisit.id]));

    const own = await truckDay({ technicianId: sam, conn: trx, now });
    expect(own.trucks.map((truck) => truck.id)).toEqual([samTruck]);
    expect(Object.keys(own.gas)).toEqual([sam]);
    expect(own.missingGateCodes).toEqual([samVisit.id]);
  });

  test('the route is today until its visits are done, then the next day that has some, tools included', async () => {
    const van = await insert('equipment', { name: 'Truck A', category: 'vehicle', status: 'active', assigned_to: sam });
    await insert('equipment', { name: 'Sample tool', category: 'tool', status: 'active', assigned_vehicle_id: van, kit_key: 'sample_tool' });
    await trx('equipment_checklists').where({ service_line: 'pest' }).delete();
    await trx('equipment_checklists').insert({ service_line: 'pest', service_type: 'Sample', checklist_items: JSON.stringify([{ items: [{ item: 'Sample ladder', kit_key: 'sample_ladder' }] }]) });
    const read = () => truckDay({ technicianId: sam, conn: trx, now });
    const [today, soon] = [etDateString(now), etDateString(addETDays(now, 3))];
    expect((await read()).date).toBe(today);
    const first = await visit(sam);
    const next = await visit(sam, { date: soon });
    await visit(alex, { date: etDateString(addETDays(now, 1)) });
    expect(await read()).toMatchObject({ date: today, trucks: [{ missingTools: [{ serviceId: first.id }] }] });
    await trx('scheduled_services').where({ id: first.id }).update({ status: 'completed' });
    expect(await read()).toMatchObject({ date: soon, trucks: [{ missingTools: [{ serviceId: next.id, tools: ['Sample ladder'] }] }] });
  });

  test('a gate code is missing only behind a confirmed keypad gate with no code saved anywhere', async () => {
    const missing = async () => (await truckDay({ technicianId: sam, conn: trx, now })).missingGateCodes;
    await visit(sam);
    await visit(sam, { neighborhoodId: await community({ accessKind: 'guardhouse' }) });
    expect(await missing()).toEqual([]);

    const onCustomer = await visit(sam, { neighborhoodId: await community() });
    expect(await missing()).toEqual([onCustomer.id]);
    await trx('property_preferences').insert({ customer_id: onCustomer.customerId, neighborhood_gate_code: '#1234' });
    expect(await missing()).toEqual([]);

    const neighborhoodId = await community();
    const inCommunity = await visit(sam, { neighborhoodId });
    expect(await missing()).toEqual([inCommunity.id]);
    // Directions nobody has confirmed are no code, and a technician is not shown them.
    await trx('neighborhood_access').insert({ neighborhood_id: neighborhoodId, access_type: 'instructions', instructions: 'Sample directions', status: 'needs_confirm', source: 'office' });
    expect(await missing()).toEqual([inCommunity.id]);
    await trx('neighborhood_access').insert({ neighborhood_id: neighborhoodId, access_type: 'keypad', code: '#5678', status: 'active', source: 'office' });
    expect(await missing()).toEqual([]);
  });

  test('a code for another home or another visit is not a code for this one', async () => {
    const missing = async () => (await truckDay({ technicianId: sam, conn: trx, now })).missingGateCodes;
    const today = await visit(sam, { neighborhoodId: await community() });
    const home = (label, primary) => insert('customer_properties', {
      customer_id: today.customerId, label, occupancy_type: 'owner_occupied', is_primary: primary, address_line1: `${label} Synthetic Way`, city: 'Bradenton', zip: '34211', active: true, address_key: randomUUID(),
    });
    const otherHome = await home('300', false);
    const code = (row) => insert('customer_access_codes', { customer_id: today.customerId, kind: 'neighborhood_gate', code: '#1234', life: 'standing', status: 'active', source_type: 'staff', value_hash: randomUUID(), ...row });
    await code({ property_id: otherHome });
    expect(await missing()).toEqual([today.id]);
    const later = await insert('scheduled_services', { customer_id: today.customerId, property_id: today.propertyId, technician_id: alex, service_type: 'Quarterly Pest Control Service', scheduled_date: etDateString(now), window_start: '15:00:00', status: 'confirmed' });
    await code({ property_id: today.propertyId, life: 'visit', scheduled_service_id: later });
    expect(await missing()).toEqual([today.id]);
    await code({ property_id: today.propertyId });
    expect(await missing()).toEqual([]);
  });

  test('the profile code is the main home\'s; a second home needs its own', async () => {
    const missing = async () => (await truckDay({ technicianId: sam, conn: trx, now })).missingGateCodes;
    const today = await visit(sam, { neighborhoodId: await community() });
    await trx('customer_properties').where({ id: today.propertyId }).update({ is_primary: false, label: 'Second' });
    await insert('customer_properties', { customer_id: today.customerId, label: 'Main', occupancy_type: 'owner_occupied', is_primary: true, address_line1: '400 Synthetic Way', city: 'Bradenton', zip: '34211', active: true, address_key: randomUUID() });
    await trx('property_preferences').insert({ customer_id: today.customerId, neighborhood_gate_code: '#1234' });
    expect(await missing()).toEqual([today.id]);
    await trx('property_preference_overrides').insert({ customer_id: today.customerId, property_id: today.propertyId, overrides: JSON.stringify({ neighborhood_gate_code: '#5678' }) });
    expect(await missing()).toEqual([]);
  });

  test('a store is a stop only while an order bought there waits, never for one that ships, is received or was called off', async () => {
    const tag = randomUUID(); // a store name is unique, and another suite may hold one like it
    const stores = async () => (await truckDay({ technicianId: sam, conn: trx, now })).pickups.map((store) => store.name).filter((name) => name.endsWith(tag));
    const ordered = async (vendor, status, evidence = {}, { ledger = { status: 'placed', placed_at: now }, metadata = {} } = {}) => {
      const vendorId = await insert('vendors', { name: `${vendor} ${tag}`, website: 'store.example.com', active: true });
      const productId = await insert('products_catalog', { name: `Synthetic ${randomUUID()}`, active: true, category: 'Synthetic', inventory_unit: 'oz' });
      const requestId = await insert('product_restock_requests', { product_id: productId, status, source: 'admin_order_screen', requested_quantity: 1, unit: 'oz', metadata: JSON.stringify(metadata) });
      await insert('vendor_orders', { restock_request_id: requestId, vendor_id: vendorId, adapter: 'synthetic', ...ledger, evidence: JSON.stringify(evidence) });
    };
    await ordered('Sticker Shop', 'ordered');
    await ordered('Home Depot', 'received');
    await ordered('Walmart', 'ordered', { revokedAt: now.toISOString() });
    expect(await stores()).toEqual([]);
    await ordered('SiteOne', 'ordered');
    expect(await stores()).toEqual([`SiteOne ${tag}`]);
    // An automatic order that never went out is no stop, until staff place it by hand.
    const failed = { status: 'failed', placed_at: null };
    await ordered('Lowes', 'ordered', {}, { ledger: failed });
    expect(await stores()).toEqual([`SiteOne ${tag}`]);
    await ordered('Tractor Supply', 'ordered', {}, { ledger: failed, metadata: { lastManualAction: { action: 'mark_ordered' } } });
    expect(await stores()).toEqual([`SiteOne ${tag}`, `Tractor Supply ${tag}`]);
  });

  test('a later day has its own visits, without the gas and pickups of the next route; a past day is the next route', async () => {
    const later = etDateString(addETDays(now, 3));
    await visit(sam, { neighborhoodId: await community() });
    const ahead = await visit(sam, { neighborhoodId: await community(), date: later });
    bouncie.getVehicles.mockResolvedValue([{ imei: '900000000000001', fuelLevel: 20, lastUpdated: now.toISOString() }]);
    const read = (day) => truckDay({ technicianId: sam, conn: trx, now, day });
    expect(await read(later)).toMatchObject({ date: later, gas: {}, pickups: [], missingGateCodes: [ahead.id] });
    expect(await read(etDateString(addETDays(now, -1)))).toMatchObject({ date: etDateString(now) });
  });

  test('each truck says the water its open visits take, a lawn with no size counted beside it, and a failed read names none', async () => {
    const lawn = async (sqft, over = {}) => {
      const { customerId } = await visit(sam, { serviceType: 'Lawn Care Service', ...over });
      if (sqft) await trx('customer_turf_profiles').insert({ customer_id: customerId, lawn_sqft: sqft, active: true });
    };
    await lawn(8000);
    await lawn(5000);
    await lawn(null);
    await lawn(90000, { status: 'completed' });
    await lawn(3000, { date: etDateString(addETDays(now, 2)) });
    await visit(alex);
    await visit(alex);

    const { water } = await truckDay({ conn: trx, now });
    expect(water[sam]).toEqual({ gallons: { lawn_spray_gun: 26, backpack_sprayer: 0, bg_sprayer: 0 }, lawnsNotMeasured: 1 });
    expect(water[alex]).toEqual({ gallons: { lawn_spray_gun: 0, backpack_sprayer: 3, bg_sprayer: 0.5 }, lawnsNotMeasured: 0 });
    expect(Object.keys((await truckDay({ technicianId: sam, conn: trx, now })).water)).toEqual([sam]);

    jest.spyOn(require('../services/tech-mix-plan'), 'buildRouteMixPlan').mockRejectedValueOnce(new Error('synthetic outage'));
    expect(await truckDay({ technicianId: sam, conn: trx, now })).toMatchObject({ date: etDateString(now), water: {} });
  });

  test('gas shows only a recent, real reading, and a tracker failure leaves the page working', async () => {
    const at = (over) => _test.gasOf({ fuelLevel: 50, lastUpdated: now.toISOString(), ...over }, now);
    expect(at({})).toEqual({ percent: 50, readAt: now.toISOString() });
    for (const over of [{ fuelLevel: null }, { fuelLevel: 140 }, { lastUpdated: null }, { lastUpdated: new Date(now - 25 * 3600000).toISOString() }]) expect(at(over)).toBeNull();
    await visit(sam);
    bouncie.getVehicles.mockRejectedValue(new Error('synthetic outage'));
    expect((await truckDay({ technicianId: sam, conn: trx, now })).gas).toEqual({});
  });
});
