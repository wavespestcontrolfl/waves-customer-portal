// Product pictures by id, against PostgreSQL (CI's DB-gated pass; locally set DATABASE_URL to a migrated scratch database).
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => (...args) => mockConn(...args));

const migration = require('../models/migrations/20261222180000_product_photo');
const { allProductPhotos } = require('../services/product-photos');

(SKIP ? describe.skip : describe)('product pictures on PostgreSQL', () => {
  const schema = `product_photo_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 4 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    await mockConn.raw('CREATE TABLE ??.products_catalog (LIKE public.products_catalog INCLUDING ALL)', [schema]);
    await migration.up(mockConn);
    await migration.up(mockConn);
  });
  afterAll(async () => {
    await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await mockConn.destroy();
  });

  test('only stock pictures, never an uploaded photo, without retired products or ones that have none', async () => {
    const [taurus, retired, none] = await mockConn('products_catalog').insert([
      { name: 'Taurus SC', photo_s3_key: 'product-photos/x/1.webp' }, { name: 'Demand CS', active: false },
      { name: 'Synthetic Plain SC', photo_s3_key: 'product-photos/y/1.webp' },
    ]).returning('id');
    const all = await allProductPhotos();
    expect(all[taurus.id]).toMatch(/^data:image\/webp;base64,/);
    expect(all).not.toHaveProperty(retired.id);
    expect(all).not.toHaveProperty(none.id);
  });
});
