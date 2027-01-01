'use strict';

/**
 * Real PostgreSQL: warn-only yearly chemical sum checks
 * (services/yearly-chemical-sum-warnings.js through application-limits.checkLimits)
 * against a scratch schema, including name-only rows with NULL EPA numbers so
 * PostgreSQL's `\y` word-boundary regexes are verified end-to-end.
 *
 * Self-skips without DATABASE_URL (CI runs it in the server-db job), e.g.:
 *   DATABASE_URL=postgresql://localhost:5432/waves_test \
 *     ~/.claude/bin/jest-slot --runInBand tests/yearly-chemical-sum-warnings-postgres.test.js
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knexLib = require('knex');
const { randomUUID } = require('crypto');
const applicationLimits = require('../services/application-limits');

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;

describeOrSkip('yearly chemical sum warnings on PostgreSQL (strictly warn-only)', () => {
  let db;
  let schema;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/waves_test') {
      throw new Error('This test requires a local waves_test database');
    }
    schema = `yearly_chem_sum_${randomUUID().replace(/-/g, '')}`;
    db = knexLib({ client: 'pg', connection: url.toString(), searchPath: [schema], pool: { min: 0, max: 4 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.raw('CREATE TABLE customers (id uuid PRIMARY KEY, city text, zip text)');
    await db.raw(`CREATE TABLE products_catalog (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, category text, moa_group text,
      epa_reg_number text, default_rate_per_1000 numeric, rate_unit text, active boolean DEFAULT true
    )`);
    await db.raw(`CREATE TABLE product_limits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid, match_type text, match_value text,
      limit_type text, limit_value numeric, limit_unit text, severity text,
      jurisdiction text, season_start date, season_end date, description text
    )`);
    await db.raw(`CREATE TABLE scheduled_services (
      id uuid PRIMARY KEY, customer_id uuid, property_id uuid,
      service_type text, service_key_snapshot text, service_category_snapshot text
    )`);
    await db.raw(`CREATE TABLE service_records (
      id uuid PRIMARY KEY, customer_id uuid, scheduled_service_id uuid,
      service_type text, service_line text, service_date date NOT NULL
    )`);
    await db.raw(`CREATE TABLE service_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), service_record_id uuid, product_name text,
      epa_reg_number text, application_method text, total_amount numeric, amount_unit text,
      area_value numeric, area_unit text, application_area text
    )`);
    await db.raw(`CREATE TABLE property_application_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL, service_record_id uuid,
      product_id uuid, application_date date NOT NULL, application_rate numeric(8,4), rate_unit varchar(30),
      quantity_applied numeric(8,3), quantity_unit varchar(20), area_treated_sqft integer,
      application_method varchar(50), epa_registration_number varchar(50),
      service_product_id uuid, property_id uuid, retracted_at timestamptz,
      treated_place varchar(24), treated_places varchar(24)[], area_addon_key text
    )`);
  });

  beforeEach(async () => {
    await db.raw('TRUNCATE property_application_history, service_products, service_records, scheduled_services, product_limits, products_catalog, customers');
  });

  afterAll(async () => {
    if (!db) return;
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await db.destroy();
  });

  async function recordApp({
    cust, prop, productId = null, date, rate = null, unit = null, qty = null, qtyUnit = null, areaSqft = null,
    method = null, svcKey = 'lawn_care_6wk', svcType = 'Every 6 Weeks Lawn Care', svcCat = 'lawn',
    spProductName = null, spTotalAmount = null, spAmountUnit = null, spAreaValue = null, spAreaUnit = null, spArea = null, places = null,
  }) {
    const ssId = randomUUID();
    const srId = randomUUID();
    await db('scheduled_services').insert({
      id: ssId, customer_id: cust, property_id: prop,
      service_type: svcType, service_key_snapshot: svcKey, service_category_snapshot: svcCat,
    });
    await db('service_records').insert({
      id: srId, customer_id: cust, scheduled_service_id: ssId,
      service_type: svcType, service_line: svcCat, service_date: date,
    });
    let spId = null;
    if (spProductName || spTotalAmount != null) {
      [spId] = (await db('service_products').insert({
        service_record_id: srId, product_name: spProductName, application_method: method,
        total_amount: spTotalAmount, amount_unit: spAmountUnit, area_value: spAreaValue, area_unit: spAreaUnit, application_area: spArea,
      }).returning('id')).map((r) => r.id);
    }
    await db('property_application_history').insert({
      customer_id: cust, property_id: prop, service_record_id: srId, product_id: productId,
      service_product_id: spId, application_date: date, application_rate: rate, rate_unit: unit,
      quantity_applied: qty, quantity_unit: qtyUnit, area_treated_sqft: areaSqft, application_method: method, treated_places: places,
    });
  }

  test('matches EPA-less name-only sulfentrazone history (Blindside + Dismiss NXT) in PostgreSQL and warns without blocking', async () => {
    const cust = randomUUID();
    const prop = randomUUID();
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    // Deliberately NULL epa_reg_number to prove PostgreSQL \y word-boundary matching works on names alone.
    const [{ id: blindId }] = await db('products_catalog').insert({ name: 'Blindside Herbicide', category: 'herbicide', epa_reg_number: null }).returning('id');
    const [{ id: nxtId }] = await db('products_catalog').insert({ name: 'Dismiss NXT', category: 'herbicide', epa_reg_number: null }).returning('id');

    await recordApp({ cust, prop, productId: blindId, date: '2026-04-05', rate: 0.115, unit: 'oz/1000sf', method: 'broadcast_spray' });
    await recordApp({ cust, prop, productId: nxtId, date: '2026-06-20', rate: 0.175, unit: 'fl_oz/1000sf', method: 'broadcast_spray' });

    const res = await applicationLimits.checkLimits(cust, nxtId, new Date('2026-08-10T16:00:00Z'), db, { propertyId: prop });
    expect(res.allowed).toBe(true);
    expect(res.blocks).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatchObject({
      type: 'yearly_chemical_sum',
      matchValue: 'sulfentrazone',
      severity: 'warning',
      current: 100,
    });
  });

  test('Arena granules and Arena 50 WDG add up to one clothianidin year, by name alone and by place', async () => {
    const cust = randomUUID();
    const prop = randomUUID();
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    const [{ id: sprayId }] = await db('products_catalog').insert({ name: 'Arena 50 WDG', category: 'insecticide', epa_reg_number: null }).returning('id');
    const [{ id: granuleId }] = await db('products_catalog').insert({ name: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide', category: 'insecticide', epa_reg_number: null }).returning('id');
    await recordApp({ cust, prop, productId: granuleId, date: '2026-11-19', rate: 1.84, unit: 'lb/1000sf', method: 'granular_broadcast', places: ['front'] });
    const year = async () => (await applicationLimits.checkLimits(cust, sprayId, new Date('2026-12-26T16:00:00Z'), db, { propertyId: prop, closeout: { recordId, day: '2026-12-26' } })).warnings.filter((w) => w.severity === 'warning');
    await recordApp({ cust, prop, productId: sprayId, date: '2026-12-26', rate: 0.22, unit: 'oz/1000sf', method: 'spot_treatment', places: ['back'] });
    const { service_record_id: recordId } = await db('property_application_history').where({ product_id: sprayId }).first('service_record_id');
    expect(await year()).toEqual([]);
    await db('property_application_history').where({ product_id: sprayId }).update({ treated_places: null });
    expect(await year()).toMatchObject([{ matchValue: 'clothianidin', current: 124.9 }]);
  });

  test('matches EPA-less name-only turf bifenthrin history while excluding pest perimeter sprays in PostgreSQL', async () => {
    const cust = randomUUID();
    const prop = randomUUID();
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    const [{ id: ccId }] = await db('products_catalog').insert({ name: 'LESCO Crosscheck Plus', category: 'insecticide', epa_reg_number: null }).returning('id');
    const [{ id: talakId }] = await db('products_catalog').insert({ name: 'Atticus Talak 7.9 F', category: 'insecticide', epa_reg_number: null }).returning('id');

    // Pest perimeter spray must be excluded from turf bifenthrin total
    await recordApp({
      cust, prop, productId: ccId, date: '2026-03-10', rate: 0.64, unit: 'fl_oz/gal', qty: 2.5, qtyUnit: 'fl_oz', areaSqft: 2000,
      method: 'perimeter_spray', svcKey: 'pest_general_quarterly', svcType: 'General Pest Control (Quarterly)', svcCat: 'pest_control',
    });
    await recordApp({ cust, prop, productId: ccId, date: '2026-06-01', rate: 0.5, unit: 'fl_oz/1000sf', method: 'broadcast_spray' });
    await recordApp({ cust, prop, productId: talakId, date: '2026-07-01', rate: 0.5, unit: 'fl_oz/1000sf', method: 'broadcast_spray' });

    const res = await applicationLimits.checkLimits(cust, ccId, new Date('2026-08-15T16:00:00Z'), db, { propertyId: prop });
    expect(res.allowed).toBe(true);
    expect(res.blocks).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatchObject({
      type: 'yearly_chemical_sum',
      matchValue: 'turf_bifenthrin',
      severity: 'warning',
      current: 100,
    });
  });

  test('matches EPA-less Snapshot 2.5TG rows (including legacy service_products.product_name only) over rolling 365 days in PostgreSQL', async () => {
    const cust = randomUUID();
    const prop = randomUUID();
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    const [{ id: snapId }] = await db('products_catalog').insert({ name: 'Snapshot 2.5TG', category: 'herbicide', epa_reg_number: null }).returning('id');

    // Outside rolling 365 days (366 days before 2026-08-01 -> excluded)
    await recordApp({ cust, prop, productId: snapId, date: '2025-07-31', rate: 4.6, unit: 'lb/1000sf', method: 'granular', svcType: 'Tree & Shrub', svcCat: 'tree_shrub' });
    // Inside rolling 365 days: catalog-name row, legacy sp.product_name-only row (product_id NULL), and add-on row
    await recordApp({ cust, prop, productId: snapId, date: '2025-10-01', rate: 4.6, unit: 'lb/1000sf', method: 'granular', svcType: 'Tree & Shrub', svcCat: 'tree_shrub' });
    await recordApp({
      cust, prop, productId: null, date: '2026-02-01',
      spProductName: 'Snapshot 2.5TG', spTotalAmount: 9.2, spAmountUnit: 'lb', spAreaValue: 2000, spAreaUnit: 'sqft',
      method: 'granular', svcType: 'Tree & Shrub', svcCat: 'tree_shrub',
    });
    await recordApp({ cust, prop, productId: snapId, date: '2026-06-01', rate: 4.6, unit: 'lb/1000sf', method: 'granular', svcType: 'Bed Pre-Emergent', svcCat: 'lawn' });

    const res = await applicationLimits.checkLimits(cust, snapId, new Date('2026-08-01T16:00:00Z'), db, { propertyId: prop });
    expect(res.allowed).toBe(true);
    expect(res.blocks).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatchObject({
      type: 'yearly_chemical_sum',
      matchValue: 'snapshot_2_5tg',
      severity: 'warning',
      current: 100.2,
    });
  });

  test('adds up the weed-spot ounces on one lawn over 365 days against its size in PostgreSQL', async () => {
    await db.raw('CREATE TABLE IF NOT EXISTS customer_properties (id uuid PRIMARY KEY, customer_id uuid, is_primary boolean, linear_ft_perimeter integer)');
    await db.raw('CREATE TABLE IF NOT EXISTS customer_turf_profiles (customer_id uuid, active boolean, lawn_sqft integer)');
    const cust = randomUUID();
    const [prop, other] = [randomUUID(), randomUUID()];
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    await db('customer_properties').insert([{ id: prop, customer_id: cust, is_primary: true }, { id: other, customer_id: cust, is_primary: false }]);
    await db('customer_turf_profiles').insert({ customer_id: cust, active: true, lawn_sqft: 10000 });
    const [{ id: celsiusId }] = await db('products_catalog').insert({ name: 'Celsius WG', category: 'herbicide', epa_reg_number: null }).returning('id');
    const spot = (date, oz, extra = {}) => recordApp({ cust, prop, productId: celsiusId, date, spProductName: 'Celsius WG', spTotalAmount: oz, spAmountUnit: 'oz', method: 'spot_treatment', ...extra });
    await spot('2025-08-14', 4); // day 366: out
    await spot('2025-08-16', 0.9);
    await spot('2026-06-01', 4, { prop: other }); // another lawn
    await spot('2026-08-01', 0.9);

    // The closeout's own call: inside a transaction, on the treated property.
    const sums = async (trx) => (await applicationLimits.checkLimits(cust, celsiusId, new Date('2026-08-15T16:00:00Z'), trx, { propertyId: prop }))
      .warnings.filter((w) => w.type === 'yearly_chemical_sum');
    expect(await db.transaction(sums)).toEqual([expect.objectContaining({ severity: 'warning', matchValue: 'celsius_lawn_amount', current: 105.9 })]);
  });

  test('bifenthrin spots and fire ant mounds entered in ounces count over the whole lawn, beside a spot with its own rate, in PostgreSQL', async () => {
    await db.raw('CREATE TABLE IF NOT EXISTS customer_properties (id uuid PRIMARY KEY, customer_id uuid, is_primary boolean, linear_ft_perimeter integer)');
    await db.raw('CREATE TABLE IF NOT EXISTS customer_turf_profiles (customer_id uuid, active boolean, lawn_sqft integer)');
    const cust = randomUUID();
    const prop = randomUUID();
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    await db('customer_properties').insert({ id: prop, customer_id: cust, is_primary: true });
    await db('customer_turf_profiles').insert({ customer_id: cust, active: true, lawn_sqft: 5000 });
    const [{ id: productId }] = await db('products_catalog').insert({ name: 'LESCO Crosscheck Plus', category: 'insecticide', epa_reg_number: null }).returning('id');
    const row = (date, flOz, extra = {}) => recordApp({ cust, prop, productId, date, spProductName: 'LESCO Crosscheck Plus', spTotalAmount: flOz, spAmountUnit: 'fl_oz', method: 'spot_treatment', ...extra });
    const sums = async (opts = {}) => (await applicationLimits.checkLimits(cust, productId, new Date('2026-08-15T16:00:00Z'), db, { propertyId: prop, ...opts }))
      .warnings.filter((w) => w.type === 'yearly_chemical_sum');
    await row('2026-02-10', 1); // one mound: 1 fl oz over 5,000 sq ft is 20%
    await row('2026-04-10', 1, { rate: 1, unit: 'fl_oz_per_gal', method: 'Mound drench' });
    expect(await sums()).toEqual([]);
    await row('2026-06-15', 0.5, { rate: 0.5, unit: 'fl_oz/1000sf', areaSqft: 1000 }); // the cricket spot at its own rate: 50% more
    expect(await sums()).toEqual([expect.objectContaining({ severity: 'info', matchValue: 'turf_bifenthrin', current: 90 })]);
    // The next lawn spot, entered by the gallon, still shows the year so far; a house spray by the gallon does not ask about the lawn.
    const proposed = { ratePer1000: 0.25, unit: 'fl_oz/gal' };
    expect(await sums({ proposed, serviceType: 'Every 6 Weeks Lawn Care' })).toHaveLength(1);
    expect(await sums({ proposed, serviceType: 'Quarterly Pest Control' })).toEqual([]);
    await row('2026-07-15', 1);
    expect(await sums()).toEqual([expect.objectContaining({ severity: 'warning', current: 110 })]);
  });

  test('counts outside sprays against the size saved for the home, and leaves out spot work recorded only indoors, in PostgreSQL', async () => {
    await db.raw('CREATE TABLE IF NOT EXISTS customer_properties (id uuid PRIMARY KEY, customer_id uuid, is_primary boolean, linear_ft_perimeter integer)');
    const [cust, prop] = [randomUUID(), randomUUID()];
    await db('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
    await db('customer_properties').insert({ id: prop, customer_id: cust, is_primary: true, linear_ft_perimeter: 200 });
    const [{ id: demandId }] = await db('products_catalog').insert({ name: 'Demand CS', category: 'insecticide', epa_reg_number: '100-1066' }).returning('id');
    const spray = (date, flOz, extra = {}) => recordApp({ cust, prop, productId: demandId, date, spProductName: 'Demand CS', spTotalAmount: flOz, spAmountUnit: 'fl_oz', method: 'spot_treatment', ...extra });
    await spray('2026-03-01', 5, { spArea: 'Kitchen, Interior entry points' });
    const sums = async () => (await applicationLimits.checkLimits(cust, demandId, new Date('2026-08-15T16:00:00Z'), db, { propertyId: prop }))
      .warnings.filter((w) => w.type === 'yearly_chemical_sum');
    expect(await sums()).toEqual([]);
    // 200 ft x 6 ft at 1.2 fl oz per 1,000 is 1.44 fl oz a year.
    await spray('2026-05-01', 1.8, { spArea: 'Back yard' });
    expect(await sums()).toEqual([expect.objectContaining({ severity: 'warning', matchValue: 'lambda_cyhalothrin_band', current: 125 })]);
  });

  test('works cleanly on minimal schemas that omit service_products (e.g. lawn-v13-final-pass-limits)', async () => {
    const minSchema = `yearly_chem_min_${randomUUID().replace(/-/g, '')}`;
    const minDb = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [minSchema], pool: { min: 0, max: 2 } });
    try {
      await minDb.raw('CREATE SCHEMA ??', [minSchema]);
      await minDb.raw('CREATE TABLE customers (id uuid PRIMARY KEY, city text, zip text)');
      await minDb.raw('CREATE TABLE products_catalog (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, category text, moa_group text, epa_reg_number text, default_rate_per_1000 numeric, rate_unit text, active boolean DEFAULT true)');
      await minDb.raw('CREATE TABLE product_limits (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid, match_type text, match_value text, limit_type text, limit_value numeric, limit_unit text, severity text, jurisdiction text, season_start date, season_end date, description text)');
      await minDb.raw('CREATE TABLE scheduled_services (id uuid PRIMARY KEY, customer_id uuid, property_id uuid, service_type text, service_key_snapshot text, service_category_snapshot text)');
      await minDb.raw('CREATE TABLE service_records (id uuid PRIMARY KEY, customer_id uuid, scheduled_service_id uuid, service_type text, service_line text, service_date date NOT NULL)');
      await minDb.raw('CREATE TABLE property_application_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL, service_record_id uuid, product_id uuid, application_date date NOT NULL, application_rate numeric(8,4), rate_unit varchar(30), quantity_applied numeric(8,3), quantity_unit varchar(20), area_treated_sqft integer, application_method varchar(50), epa_registration_number varchar(50), service_product_id uuid, property_id uuid, retracted_at timestamptz)');
      const cust = randomUUID();
      await minDb('customers').insert({ id: cust, city: 'Sarasota', zip: '34231' });
      const [{ id: snapId }] = await minDb('products_catalog').insert({ name: 'Snapshot 2.5TG', category: 'herbicide' }).returning('id');
      await minDb('property_application_history').insert([
        { customer_id: cust, product_id: snapId, application_date: '2026-01-10', application_rate: 4.6, rate_unit: 'lb/1000sf' },
        { customer_id: cust, product_id: snapId, application_date: '2026-04-10', application_rate: 4.6, rate_unit: 'lb/1000sf' },
        { customer_id: cust, product_id: snapId, application_date: '2026-07-10', application_rate: 4.6, rate_unit: 'lb/1000sf' },
      ]);
      const res = await applicationLimits.checkLimits(cust, snapId, new Date('2026-08-01T16:00:00Z'), minDb);
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings[0]).toMatchObject({ type: 'yearly_chemical_sum', matchValue: 'snapshot_2_5tg', severity: 'warning' });
    } finally {
      await minDb.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [minSchema]);
      await minDb.destroy();
    }
  });
});
