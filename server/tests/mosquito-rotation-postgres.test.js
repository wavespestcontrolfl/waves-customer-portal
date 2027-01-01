/**
 * Real PostgreSQL: which past sprays the mosquito rotation reads (services/mosquito-rotation.js), on a scratch schema.
 * Self-skips without DATABASE_URL; CI runs it in the server-db job.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knexLib = require('knex');
const { randomUUID } = require('crypto');
const { mosquitoMixFor } = require('../services/mosquito-rotation');

const SKIP = !process.env.DATABASE_URL;
const VISIT_DAY = '2027-03-31';

(SKIP ? describe.skip : describe)('mosquito rotation on PostgreSQL', () => {
  let db;
  let schema;
  const propA = randomUUID();
  const propB = randomUUID();

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/waves_test') throw new Error('This test requires a local waves_test database');
    schema = `mosquito_rotation_${randomUUID().replace(/-/g, '')}`;
    db = knexLib({ client: 'pg', connection: url.toString(), searchPath: [schema], pool: { min: 0, max: 2 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.raw(`
      CREATE TABLE products_catalog (id uuid PRIMARY KEY, name text, active_ingredient text);
      CREATE TABLE scheduled_services (id uuid PRIMARY KEY, property_id uuid, service_type text, service_key_snapshot text);
      CREATE TABLE service_records (id uuid PRIMARY KEY, scheduled_service_id uuid, service_type text);
      CREATE TABLE service_products (id uuid PRIMARY KEY, product_name text, active_ingredient text);
      CREATE TABLE property_application_history (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL, service_record_id uuid, product_id uuid, service_product_id uuid,
        application_date date NOT NULL, property_id uuid, retracted_at timestamptz
      );`);
  });
  afterAll(async () => {
    if (!db) return;
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await db.destroy();
  });

  // One completed visit that put one product down.
  async function spray({ cust, property = null, day, name, ingredient, service = 'Monthly Mosquito Control Service', retracted = false }) {
    const [visitId, recordId, productId] = [randomUUID(), randomUUID(), randomUUID()];
    await db('products_catalog').insert({ id: productId, name, active_ingredient: ingredient });
    await db('scheduled_services').insert({ id: visitId, property_id: property, service_type: service });
    await db('service_records').insert({ id: recordId, scheduled_service_id: visitId, service_type: service });
    await db('property_application_history').insert({
      customer_id: cust, service_record_id: recordId, product_id: productId, application_date: day, property_id: property, retracted_at: retracted ? new Date() : null,
    });
    return visitId;
  }
  const POLY = { name: 'Suspend Polyzone', ingredient: 'Deltamethrin 4.75%' };
  const CROSS = { name: 'LESCO Crosscheck Plus', ingredient: 'Bifenthrin 7.9%' };
  const mixFor = async (cust, { property = null, id = randomUUID() } = {}) => (await mosquitoMixFor(
    db, { id, customer_id: cust, property_id: property, scheduled_date: VISIT_DAY, service_type: 'Monthly Mosquito Control Service' }, { serviceKey: 'mosquito_monthly' },
  )).mix;

  it('reads the mosquito sprays, and any bifenthrin by its ingredient from another service', async () => {
    const cust = randomUUID();
    expect(await mixFor(cust)).toBe('start');
    await spray({ cust, day: '2027-03-01', ...POLY });
    expect(await mixFor(cust)).toBe('bifenthrin');
    await spray({ cust, day: '2027-03-10', name: 'Sample generic 7.9 F', ingredient: 'bifenthrin', service: 'Quarterly Pest Control' });
    expect(await mixFor(cust)).toBe('polyzone');
  });

  it('counts Adjourn as the spray it replaced, and a dust with the same active not at all', async () => {
    const cust = randomUUID();
    await spray({ cust, day: '2027-03-20', name: 'Delta Dust', ingredient: 'Deltamethrin 0.05%', service: 'Quarterly Pest Control' });
    expect(await mixFor(cust)).toBe('start');
    await spray({ cust, day: '2027-03-20', name: 'Adjourn SC', ingredient: 'Deltamethrin 4.75%' });
    await spray({ cust, day: '2027-03-25', ...CROSS });
    expect(await mixFor(cust)).toBe('none');
  });

  it('leaves out a retracted row, another product, a later day and this visit’s own record', async () => {
    const cust = randomUUID();
    await spray({ cust, day: '2027-03-01', ...POLY, retracted: true });
    await spray({ cust, day: '2027-03-01', name: 'Taurus SC', ingredient: 'Fipronil 9.1%' });
    await spray({ cust, day: '2027-04-01', ...POLY });
    const own = await spray({ cust, day: VISIT_DAY, ...CROSS });
    expect(await mixFor(cust, { id: own })).toBe('start');
  });

  it('counts the home from every account, this customer’s unplaced rows, and never their other home', async () => {
    const cust = randomUUID();
    await spray({ cust, property: propB, day: '2027-03-01', ...POLY });
    expect(await mixFor(cust, { property: propA })).toBe('start');
    await spray({ cust, day: '2027-03-02', ...POLY });
    expect(await mixFor(cust, { property: propA })).toBe('bifenthrin');
    await spray({ cust: randomUUID(), property: propA, day: '2027-03-04', ...CROSS });
    expect(await mixFor(cust, { property: propA })).toBe('polyzone');
  });
});
