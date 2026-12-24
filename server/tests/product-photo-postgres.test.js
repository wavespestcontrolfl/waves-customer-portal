// A product's staff photo, against PostgreSQL (CI's DB-gated pass; locally set DATABASE_URL to a migrated scratch
// database). The bucket is mocked; the picture itself goes through the real resize.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const sharp = require('sharp');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(), deletePhoto: jest.fn(), getViewUrl: jest.fn() }));

const photos = require('../services/photos');
const migration = require('../models/migrations/20261222180000_product_photo');
const equipmentMigration = require('../models/migrations/20261224020000_equipment_photo');
const { allProductPhotos, photoFor, setEquipmentPhoto, setProductPhoto, productPhotoUrl } = require('../services/product-photos');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('product photo on PostgreSQL', () => {
  const schema = `product_photo_${randomUUID().replaceAll('-', '')}`;
  let product;
  let file;

  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 4 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    await mockConn.raw('CREATE TABLE ??.products_catalog (LIKE public.products_catalog INCLUDING ALL)', [schema]);
    await migration.up(mockConn);
    await migration.up(mockConn);
    await mockConn.raw('CREATE TABLE ??.equipment (LIKE public.equipment INCLUDING ALL)', [schema]);
    await equipmentMigration.up(mockConn);
    [product] = await mockConn('products_catalog').insert({ name: 'Synthetic SC' }).returning('*');
    // Taken sideways, with a camera note in the file: both are gone from what is stored.
    const buffer = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#aa3322' } })
      .withExif({ IFD0: { Make: 'SyntheticCam' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    file = { originalname: 'IMG_1.jpg', buffer };
  });
  beforeEach(() => {
    photos.putPhotoBuffer.mockReset().mockResolvedValue('ok');
    photos.deletePhoto.mockReset().mockResolvedValue();
    photos.getViewUrl.mockReset().mockImplementation(async (key) => `https://signed.example/${key}`);
  });
  afterAll(async () => {
    await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await mockConn.destroy();
  });
  const savedKey = async () => (await mockConn('products_catalog').where({ id: product.id }).first()).photo_s3_key;

  test('stores a small upright copy, answers a signed link, and a new photo removes the old one', async () => {
    const first = await setProductPhoto(product.id, file);
    const [key, stored, type] = photos.putPhotoBuffer.mock.calls[0];
    expect(key).toMatch(new RegExp(`^product-photos/${product.id}/\\d+\\.webp$`));
    expect(type).toBe('image/webp');
    const meta = await sharp(stored).metadata();
    expect([meta.format, meta.width, meta.height, meta.exif]).toEqual(['webp', 240, 480, undefined]);
    expect(first).toEqual({ photoUrl: `https://signed.example/${key}` });
    expect(await savedKey()).toBe(key);
    expect(photos.deletePhoto).not.toHaveBeenCalled();

    photos.deletePhoto.mockRejectedValue(new Error('storage down'));
    await setProductPhoto(product.id, file);
    expect(photos.deletePhoto).toHaveBeenCalledWith(key);
    expect(await savedKey()).toBe(photos.putPhotoBuffer.mock.calls[1][0]);
  });

  test('refuses no file, a file that is not a picture, a broken picture and an unknown product, and changes nothing', async () => {
    const before = await savedKey();
    const broken = { originalname: 'a.jpg', buffer: file.buffer.subarray(0, 60) };
    for (const bad of [undefined, { originalname: 'a.jpg', buffer: Buffer.from('<html>') }, broken]) {
      await expect(setProductPhoto(product.id, bad)).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(setProductPhoto(randomUUID(), file)).rejects.toMatchObject({ statusCode: 404 });
    expect(photos.putPhotoBuffer).not.toHaveBeenCalled();
    expect(await savedKey()).toBe(before);
  });

  test('a piece of equipment keeps its photo on its own row and in its own folder', async () => {
    const [item] = await mockConn('equipment').insert({ name: 'Synthetic reel', category: 'reel' }).returning('*');
    const { photoUrl } = await setEquipmentPhoto(item.id, file);
    const [key] = photos.putPhotoBuffer.mock.calls[0];
    expect(key).toMatch(new RegExp(`^equipment-photos/${item.id}/\\d+\\.webp$`));
    expect(photoUrl).toBe(`https://signed.example/${key}`);
    expect((await mockConn('equipment').where({ id: item.id }).first()).photo_s3_key).toBe(key);
    await expect(setEquipmentPhoto(product.id, file)).rejects.toMatchObject({ statusCode: 404, message: 'Equipment not found' });
  });

  test('the office photo wins over the starter picture, which wins over nothing', async () => {
    expect(await photoFor({ name: 'Taurus SC', photo_s3_key: 'product-photos/x/1.webp' })).toBe('https://signed.example/product-photos/x/1.webp');
    expect(await photoFor({ name: 'Taurus SC', photo_s3_key: null })).toMatch(/^data:image\/webp;base64,/);
    expect(await photoFor({ name: 'Synthetic SC', photo_s3_key: null })).toBeNull();
  });

  test('all pictures by id: the office photo or the starter one, without retired products or ones that have none', async () => {
    const [taurus, retired, none] = await mockConn('products_catalog').insert([
      { name: 'Taurus SC' }, { name: 'Demand CS', active: false }, { name: 'Synthetic Plain SC' },
    ]).returning('id');
    const all = await allProductPhotos();
    expect(all[taurus.id]).toMatch(/^data:image\/webp;base64,/);
    expect(all).not.toHaveProperty(retired.id);
    expect(all).not.toHaveProperty(none.id);
    expect(all[product.id]).toBe(`https://signed.example/${await savedKey()}`);
  });

  test('no photo and a link that cannot be signed both read as no picture', async () => {
    expect(await productPhotoUrl(null)).toBeNull();
    photos.getViewUrl.mockRejectedValue(new Error('no credentials'));
    expect(await productPhotoUrl('product-photos/x/1.webp')).toBeNull();
  });
});
