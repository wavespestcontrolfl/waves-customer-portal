/**
 * The sizes on file for the property an estimate is for, on real PostgreSQL and through the real property lookup route
 * (GATE_ESTIMATE_SAVED_SIZES). Synthetic rows only; the outside lookup is stubbed.
 */
const { randomUUID } = require('crypto');
const express = require('express');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockRole = 'admin';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (req, _res, next) => { Object.assign(req, { techRole: mockRole, technicianId: '00000000-0000-4000-8000-0000000000aa' }); next(); };
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate: pass, requireAdmin: pass, requireTechOrAdmin: pass };
});
jest.mock('../services/property-lookup/ai-property-lookup', () => ({
  ...jest.requireActual('../services/property-lookup/ai-property-lookup'),
  lookupPropertyFromAITrio: jest.fn(async () => null), lookupStoriesFromAI: jest.fn(async () => null),
}));

jest.setTimeout(30000);

postgres('sizes on file for a new estimate', () => {
  const HOME = { address_line1: '418 Oak St', city: 'Bradenton', state: 'FL', zip: '34205' };
  const HOME_LINE = '418 Oak Street, Bradenton, FL 34205, USA';
  const NONE = { lawnSqFt: null, bedSqFt: null, palmCount: null, grassType: null };
  const { fetch: realFetch } = global;
  let db; let load; let server; let base; let customerId;

  const property = (over) => db('customer_properties').insert({ id: randomUUID(), customer_id: customerId, active: true, is_primary: false, address_key: randomUUID(), ...HOME, ...over });
  const turf = (over) => db('customer_turf_profiles').insert({ customer_id: customerId, active: true, ...over });
  const lookup = async (body) => (await realFetch(`${base}/property-lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: HOME_LINE, ...body }) })).json();

  beforeAll(async () => {
    global.fetch = jest.fn(async () => { throw new Error('no outside calls'); });
    db = require('../models/db');
    load = require('../services/saved-property-facts').loadSavedPropertyFacts;
    const app = express().use(express.json()).use('/walkup', require('../routes/tech-walkup-estimates')).use(require('../routes/property-lookup-v2'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    global.fetch = realFetch;
    delete process.env.GATE_ESTIMATE_SAVED_SIZES;
    await new Promise((resolve) => { server.close(resolve); });
    await db.destroy();
  });
  beforeEach(async () => {
    mockRole = 'admin';
    process.env.GATE_ESTIMATE_SAVED_SIZES = 'true';
    customerId = randomUUID();
    await db('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Sizes', phone: '+19415550100', ...HOME, property_sqft: 2000, bed_sqft: 700, palm_count: 3 });
    await db('customer_properties').where({ customer_id: customerId }).del();
  });
  afterEach(async () => {
    for (const table of ['customer_turf_profiles', 'property_preferences', 'customer_properties']) await db(table).where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  it('reads the home: the turf profile, then the property, then the customer', async () => {
    await property({ is_primary: true, bed_sqft: 900 });
    await turf({ lawn_sqft: 4321, grass_type: 'zoysia' });
    expect(await load({ customerId, address: HOME_LINE })).toEqual({ lawnSqFt: 4321, bedSqFt: 900, palmCount: 3, grassType: 'zoysia' });
  });

  it('reads a profile that names Bahia only by its old track code, before the older customer text', async () => {
    // Bahia named with another grass is a mixed lawn: the office picks.
    await db('customers').where({ id: customerId }).update({ lawn_type: 'Bahia / Paspalum' });
    expect((await load({ customerId, address: HOME_LINE })).grassType).toBeNull();
    await db('customers').where({ id: customerId }).update({ lawn_type: 'St. Augustine' });
    await property({ is_primary: true });
    await turf({ track_key: 'D' });
    expect((await load({ customerId, address: HOME_LINE })).grassType).toBe('bahia');
    // A grass somebody recorded outranks the old code.
    await db('customer_turf_profiles').where({ customer_id: customerId }).update({ grass_type: 'st_augustine' });
    expect((await load({ customerId, address: HOME_LINE })).grassType).toBe('st_augustine');
  });

  it('does not take a size nobody recorded as a lawn: it can be the house', async () => {
    await property({ is_primary: true, property_sqft: 2000 });
    expect((await load({ customerId, address: HOME_LINE })).lawnSqFt).toBeNull();
  });

  it('keeps a recorded none: no beds, no palms, no lawn', async () => {
    const { addressKey } = require('../services/customer-properties');
    const none = { sqft: 0, source: 'field', reviewedAt: '2026-12-01T12:00:00Z', reviewedBy: 'fixture' };
    await property({
      is_primary: true, bed_sqft: 0, property_sqft: 0, palm_count: 4,
      service_area_measurements: { addressKey: addressKey(HOME), areas: { beds: none, lawn: none }, palms: { small: 0, medium: 0, large: 0 } },
    });
    expect(await load({ customerId, address: HOME_LINE })).toMatchObject({ lawnSqFt: 0, bedSqFt: 0, palmCount: 0 });
  });

  it('after a move, only what was confirmed for the new home counts', async () => {
    await property({ is_primary: true, bed_sqft: 900, palm_count: 5, lawn_type: 'Bermuda' });
    await turf({ lawn_sqft: 4321, grass_type: 'zoysia' });
    await db('property_preferences').where({ customer_id: customerId }).del();
    await db('property_preferences').insert({ customer_id: customerId, irrigation_home_changed_at: new Date() });
    expect(await load({ customerId, address: HOME_LINE })).toEqual(NONE);
    await require('../services/irrigation-schedule-confirmation').confirmIrrigationFields(db, customerId, ['turf_lawn_sqft', 'turf_grass']);
    expect(await load({ customerId, address: HOME_LINE })).toEqual({ ...NONE, lawnSqFt: 4321, grassType: 'zoysia' });
  });

  it('gives a second property its own sizes, never the home’s', async () => {
    await property({ is_primary: true });
    await property({ address_line1: '9 Pine Ave', property_sqft: 6100, lawn_type: 'Bermuda' });
    await turf({ lawn_sqft: 4321, grass_type: 'zoysia' });
    expect(await load({ customerId, address: '9 Pine Ave, Bradenton, FL 34205' })).toEqual({ ...NONE, lawnSqFt: 6100, grassType: 'bermuda' });
  });

  it.each([
    ['another house', '420 Oak St, Bradenton, FL 34205'],
    ['a unit in the building', '418 Oak St Apt 2, Bradenton, FL 34205'],
    ['the same street in another city', '418 Oak St, Venice, FL 34285'],
  ])('answers nothing for %s', async (_what, address) => {
    await property({ is_primary: true });
    await turf({ lawn_sqft: 4321 });
    expect(await load({ customerId, address })).toBeNull();
  });

  it('comes with the lookup for an admin who asks, also when the lookup finds nothing', async () => {
    await property({ is_primary: true });
    await turf({ lawn_sqft: 4321 });
    expect((await lookup({ savedSizes: true, customerId })).savedFacts).toMatchObject({ lawnSqFt: 4321 });
    expect((await lookup({ savedSizes: true, customerId: '' })).savedFacts).toBeNull();
    expect(await lookup({ customerId })).not.toHaveProperty('savedFacts');
  });

  it('a technician cannot name a customer, and off means off', async () => {
    await property({ is_primary: true });
    await turf({ lawn_sqft: 4321 });
    mockRole = 'technician';
    expect((await lookup({ savedSizes: true, customerId })).savedFacts).toBeNull();
    mockRole = 'admin';
    delete process.env.GATE_ESTIMATE_SAVED_SIZES;
    expect(await lookup({ savedSizes: true, customerId })).not.toHaveProperty('savedFacts');
  });

  it('the walk-up screen gets the sizes of its own visit’s customer, whoever the request names', async () => {
    const walkup = require('../services/tech-walkup-estimates');
    const gates = jest.spyOn(require('../config/feature-gates'), 'walkupTechEstimateLive').mockReturnValue(true);
    const intake = jest.spyOn(walkup, 'loadScopedIntake').mockResolvedValue({ submitted_address: HOME_LINE });
    const bound = jest.spyOn(walkup, 'resolveIntakeCustomerBinding').mockResolvedValue({ effectiveCustomerId: customerId });
    const techId = '00000000-0000-4000-8000-0000000000aa';
    await db('technicians').insert({ id: techId, name: 'Fixture Tech', role: 'technician', active: true, can_create_estimates: true });
    const ask = async (body) => (await realFetch(`${base}/walkup/intakes/i1/property-lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ savedSizes: true, ...body }) })).json();
    mockRole = 'technician';
    try {
      await property({ is_primary: true });
      await turf({ lawn_sqft: 4321 });
      expect((await ask({ customerId: randomUUID() })).savedFacts).toMatchObject({ lawnSqFt: 4321 });
      bound.mockResolvedValue({ effectiveCustomerId: null });
      expect((await ask({ customerId })).savedFacts).toBeNull();
    } finally {
      await db('technicians').where({ id: techId }).del();
      for (const spy of [gates, intake, bound]) spy.mockRestore();
    }
  });
});
