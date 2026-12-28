// The Brief's Price section through PostgreSQL: the price a visit shows, what makes it up, and the rodent price list, which must
// agree with what a new quote charges. Needs a migrated database (the Database suite in CI). Every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('crypto');
const knex = require('knex');
const { generateEstimate, syncConstantsFromDB } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { applyRodentBundle, priceRodentBirdBoxes, priceRodentExclusionV2, priceRodentWireMesh, priceSanitation } = require('../services/pricing-engine/service-pricing');
const { RODENT } = require('../services/pricing-engine/constants');
const { visitPrice, priceListFor } = require('../services/visit-price');
const { withPriceList, keepRevision } = require('../services/visit-sop');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
const ADDRESS = { line1: '100 Sample Street', city: 'Bradenton', zip: '34205' };
const GATES = ['GATE_SEAL_SPOT_PRICE_175', 'GATE_EXCLUSION_ROOF_STYLE_PRICING', 'GATE_EXCLUSION_WHOLE_HOME', 'GATE_EXCLUSION_PRICING_V2'];
let database;
let mockPg;

const dollars = (text) => Number(String(text).replace(/[^0-9.]/g, ''));
const priceOf = (groups, title, label) => groups.find((group) => group.title === title)?.rows.find((row) => row.label === label)?.price;

describeDb('the price of a visit (PostgreSQL)', () => {
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => { GATES.forEach((gate) => delete process.env[gate]); mockPg = await database.transaction(); await syncConstantsFromDB(mockPg); });
  afterEach(async () => { GATES.forEach((gate) => delete process.env[gate]); const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(() => database?.destroy());

  async function visit(serviceKey, { services, status = 'accepted', billing = {}, sold = {}, ...fields } = {}) {
    const customerId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Customer', phone: '+15005550006',
      address_line1: ADDRESS.line1, city: ADDRESS.city, zip: ADDRESS.zip, ...billing });
    let estimateId = null;
    if (services) {
      const engineInputs = { homeSqFt: 2000, stories: 1, lotSqFt: 8000, services, ...sold };
      const result = mapV1ToLegacyShape(generateEstimate(engineInputs));
      const [estimate] = await mockPg('estimates').insert({ customer_id: customerId, status, address: `${ADDRESS.line1}, ${ADDRESS.city}, FL ${ADDRESS.zip}`,
        onetime_total: result.oneTime.total, estimate_data: JSON.stringify({ engineInputs, result }), token: randomUUID() }).returning('id');
      estimateId = estimate.id;
    }
    const service = await mockPg('services').where({ service_key: serviceKey }).first('id', 'name');
    const [row] = await mockPg('scheduled_services').insert({ customer_id: customerId, scheduled_date: '2026-12-29', service_type: service.name,
      service_id: service.id, status: 'confirmed', source_estimate_id: estimateId, ...fields }).returning('*');
    return row;
  }
  const SANITATION = { sanitation: { tier: 'standard', affectedSqFt: 900, insulationRemovalCuFt: 14 } };

  test('a sanitation visit shows its quoted price, what makes it up to the dollar, and the cost of more', async () => {
    const price = await visitPrice(await visit('rodent_sanitation_standard', { services: SANITATION, estimated_price: 790 }));
    expect(price.amount).toBe('$790');
    expect(price.rows).toEqual([
      { label: 'Up to 750 sq ft', price: '$695' }, { label: '150 sq ft more', price: '$45' },
      { label: '4 cu ft more debris', price: '$48' }, { label: 'Rounding', price: '$2' },
    ]);
    expect(price.groups).toEqual([{ title: 'If there is more', rows: [
      { label: 'Each extra sq ft', price: '$0.30' }, { label: 'Each extra cu ft of debris', price: '$12' }] }]);
  });

  test('a cleanup booked with no quote lists the price of every size', async () => {
    const [group] = (await visitPrice(await visit('rodent_sanitation_standard', { estimated_price: 395 }))).groups;
    expect(group.title).toBe('Sanitation');
    expect(group.rows.slice(0, 3).map((line) => line.price)).toEqual(['$395', '$695', '$995']);
  });

  test("the visit's own booked price wins over the quote, and the quote's sizes are not shown under a price they do not add up to", async () => {
    const price = await visitPrice(await visit('rodent_sanitation_standard', { services: SANITATION, estimated_price: 700 }));
    expect(price).toMatchObject({ amount: '$700', rows: [] });
  });

  test('a visit booked with no price shows its accepted quote, never one the customer has not accepted', async () => {
    expect((await visitPrice(await visit('rodent_sanitation_standard', { services: SANITATION }))).amount).toBe('$790');
    expect((await visitPrice(await visit('rodent_sanitation_standard', { services: SANITATION, status: 'sent' }))).amount).toBeNull();
  });

  test('exclusion shows its spots and covers, without the sanitation on the same quote', async () => {
    const services = { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 3, standardBirdBoxes: 2 }, ...SANITATION };
    const price = await visitPrice(await visit('rodent_exclusion', { services, estimated_price: 525 }));
    expect(price.rows).toEqual([{ label: 'Spots sealed', price: '$225' }, { label: 'Roof covers', price: '$300' }]);
    expect((await visitPrice(await visit('rodent_exclusion', { services, estimated_price: 1315 }))).rows).toEqual([]);
  });

  test('a package discount is never left out: with no booked price, no price is shown', async () => {
    const services = { rodentTrapping: {}, exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 9 }, ...SANITATION };
    const row = await visit('rodent_trapping', { services });
    expect((await visitPrice(row)).amount).toBeNull();
    expect((await visitPrice({ ...row, estimated_price: '315.00' })).amount).toBe('$315');
  });

  test.each([['cockroach_control', {}], ['german_roach', { germanRoachReplay: { price: 350, visits: 2 } }]])('%s says how many visits its price covers', async (key, sold) => {
    expect(await visitPrice(await visit(key, { services: { germanRoach: {} }, sold, estimated_price: 350 })))
      .toMatchObject({ amount: '$350', rows: [{ label: 'Visits included', price: '2' }], groups: [] });
  });

  test('a service with no price and no price list has no Price section, and a free visit says No charge', async () => {
    expect(await visitPrice(await visit('lawn_inspection'))).toBeNull();
    expect((await visitPrice(await visit('lawn_inspection', { estimated_price: 0 }))).amount).toBe('No charge');
  });

  test.each([
    ['a callback with a price bills it', { is_callback: true, estimated_price: 95 }, '$95'],
    ['a callback with no price is free', { is_callback: true }, 'No charge'],
    ['a $0 visit on per-application billing bills the fee', { estimated_price: 0, billing: { billing_mode: 'per_application', per_application_fee: 117 } }, '$117'],
    ['monthly dues are never shown as a visit price', { billing: { monthly_rate: 55 } }, null],
  ])('%s', async (_, fields, amount) => {
    expect((await visitPrice(await visit('rodent_trapping', fields))).amount).toBe(amount);
  });

  test('mesh and roof covers sold on their own list their own prices', async () => {
    const [mesh] = await priceListFor('rodent_wire_mesh');
    const ft = (meshSubstrate, meshLinearFeet) => priceRodentWireMesh({ meshSubstrate, meshLinearFeet }).price;
    expect(mesh.rows.map((row) => [row.label, row.price].flatMap((text) => (text.match(/\$[\d,.]+/g) || []).map(dollars)))).toEqual(
      ['wood_soft', 'concrete_masonry', 'roofline_soffit_eave', 'tile_steep_fragile_roofline'].map((key) => [ft(key, 0), ft(key, 101) - ft(key, 100)]));
    const [covers] = await priceListFor('rodent_bird_box');
    const box = (birdBoxType, birdBoxQuantity = 1) => priceRodentBirdBoxes({ birdBoxType, birdBoxQuantity }).price;
    expect(covers.rows.map((row) => dollars(row.price))).toEqual([box('small_bird_box'), box('standard_bird_box'),
      box('standard_bird_box', 2) - box('standard_bird_box'), box('large_bird_box'), box('oversized_complex_custom')]);
  });

  test('a rodent inspection lists every rodent price once', async () => {
    const booked = await visitPrice(await visit('rodent_inspection', { estimated_price: 75 }));
    expect(booked.amount).toBe('$75');
    expect(booked.groups.map((group) => group.title)).toEqual(['Trapping', 'Exclusion', 'Sanitation', 'Booked together']);
    expect((await visitPrice(await visit('rodent_inspection'))).groups[0].title).toBe('Inspection');
  });

  test.each([[{}], [{ GATE_SEAL_SPOT_PRICE_175: 'true' }], [{ GATE_SEAL_SPOT_PRICE_175: 'true', GATE_EXCLUSION_ROOF_STYLE_PRICING: 'true', GATE_EXCLUSION_PRICING_V2: 'true' }]])(
    'the exclusion list charges what a new quote does with %j', async (on) => {
      Object.assign(process.env, on);
      const groups = await priceListFor('rodent_exclusion_only');
      const v2 = on.GATE_EXCLUSION_PRICING_V2 === 'true';
      // One more of each, on a job already over its minimum.
      const each = (field, more = {}) => {
        const quote = (count) => priceRodentExclusionV2({ customBirdBoxes: 4, meshSoftLF: 100, waiveInspection: true, ...more, [field]: (more[field] || 0) + count, exclusionPricingV2: v2 }).price;
        return (quote(20) - quote(10)) / 10;
      };
      const roof = String(priceOf(groups, 'Exclusion', 'Roof spot')).split(' to ').map(dollars);
      expect(dollars(priceOf(groups, 'Exclusion', 'Ground spot'))).toBe(each('standardWireMeshPoints'));
      expect(roof[0]).toBe(each('advancedWireMeshPoints'));
      const hardest = each('advancedWireMeshPoints', { stories: 2, ...(on.GATE_EXCLUSION_ROOF_STYLE_PRICING && { roofStyle: 'flat_tile' }) });
      expect(roof.at(-1)).toBeCloseTo(hardest, 0);
      expect(dollars(priceOf(groups, 'Exclusion', 'Mesh, hard surface'))).toBe(each('meshConcreteLF'));
      expect(dollars(priceOf(groups, 'Exclusion', 'Minimum'))).toBe(priceRodentExclusionV2({ waiveInspection: true, exclusionPricingV2: v2 }).price);
    });

  test('a package discount stops at the minimum the list names, for each sanitation size', async () => {
    const { rows } = (await priceListFor('rodent_inspection')).find((group) => group.title === 'Booked together');
    const { trapSanitation, trapExclusion, fullRemediation } = RODENT.bundles;
    const cheapest = (bundle, floor = bundle.floor) => applyRodentBundle(floor + 1, { ...bundle, floor }).discounted;
    expect(rows.map((row) => row.label.match(/\$[\d,]+/g).map(dollars))).toEqual([
      [cheapest(trapSanitation)], [cheapest(trapExclusion)], ['light', 'standard', 'heavy'].map((tier) => cheapest(fullRemediation, fullRemediation.floors[tier]))]);
    expect(rows.every((row) => row.label.endsWith(' minimum'))).toBe(true);
  });

  test('a price changed in Settings changes the list', async () => {
    const saved = await mockPg('pricing_config').where({ config_key: 'rodent_sanitation' }).first('data');
    await mockPg('pricing_config').where({ config_key: 'rodent_sanitation' })
      .update({ data: JSON.stringify({ ...saved.data, light: { ...saved.data.light, base: 425, floor: 425 } }) });
    await syncConstantsFromDB(mockPg);
    expect(priceOf(await priceListFor('rodent_inspection'), 'Sanitation', 'Up to 300 sq ft')).toBe('$425');
    expect(priceSanitation({ tier: 'light', affectedSqFt: 300 }).price).toBe(425);
    await mockPg('pricing_config').where({ config_key: 'rodent_sanitation' }).update({ data: JSON.stringify(saved.data) });
    await syncConstantsFromDB(mockPg);
  });

  test('the SOP carries the list, and a saved revision never does', async () => {
    const sop = await withPriceList({ available: true, revision: 'abc1234567', service: { name: 'Rodent Trapping Service', serviceKey: 'rodent_trapping' } });
    expect(sop.priceList[0]).toEqual({ title: 'Trapping', rows: [{ label: 'Setup and 1 check', price: '$350' }, { label: 'Each extra check', price: '$95' }] });
    await keepRevision(mockPg, sop);
    expect((await mockPg('sop_revisions').where({ revision: 'abc1234567' }).first('content')).content).not.toHaveProperty('priceList');
  });
});
