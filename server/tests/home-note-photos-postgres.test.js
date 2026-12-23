const SKIP = !process.env.DATABASE_URL;
// Photos beside "About this home" on PostgreSQL: a unique schema with the tables the foreign keys, audit row and clean-up note need.
const knex = require('knex');
const sharp = require('sharp');
const { randomUUID } = require('crypto');

const mockHolder = {};
const mockStore = new Map();
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockHolder.db(...args),
  get: (_t, prop) => mockHolder.db[prop],
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config', () => ({ ...jest.requireActual('../config'), s3: { bucket: 'fixture', photoPrefix: 'service-photos/' } }));
jest.mock('../services/photos', () => ({
  getViewUrl: jest.fn(async (key) => `https://fixture.invalid/${key}`),
  putPhotoBuffer: jest.fn(async (key, buffer) => { mockStore.set(key, buffer); }),
  deletePhoto: jest.fn(async (key) => { mockStore.delete(key); }),
}));

const migration = require('../models/migrations/20261222190000_home_note_photos');
const { MAX_PHOTOS, withPhotos, addPhoto, removePhoto } = require('../services/home-note-photos');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('home note photos on PostgreSQL', () => {
  let database;
  let customerId;
  let data;
  const schema = `home_photo_${randomUUID().replaceAll('-', '')}`;
  const actor = { type: 'technician', id: randomUUID(), ip: '127.0.0.1', userAgent: 'jest' };
  const authorize = (work) => database.transaction((trx) => work(trx, { customer_id: customerId }));
  const add = (extra = {}, auth = authorize) => addPhoto({ data, expectedCustomerId: customerId, actor, ...extra }, auth);
  const rows = () => database('home_note_photos').select();

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 4 } });
    mockHolder.db = database;
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.raw('CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), deleted_at timestamptz)');
    await database.raw(`CREATE TABLE audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_type varchar(32) NOT NULL, actor_id uuid, action varchar(96) NOT NULL,
      resource_type varchar(48), resource_id uuid, metadata jsonb DEFAULT '{}', ip_address varchar(64), user_agent text, created_at timestamptz DEFAULT now())`);
    await database.raw('CREATE TABLE activity_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action text, description text, metadata jsonb)');
    await migration.up(database);
    data = (await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#888' } }).jpeg()
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '27/1 30/1 0/1' } }).toBuffer()).toString('base64');
  });
  beforeEach(async () => {
    mockStore.clear();
    await database.raw('TRUNCATE customers, audit_log, activity_log CASCADE');
    [{ id: customerId }] = await database('customers').insert({}).returning('id');
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  test('a photo is stored small, without its location, and comes back as a signed link', async () => {
    const out = await add();
    expect(out).toMatchObject({ status: 200, photos: [{ url: expect.stringContaining('service-photos/home-notes/') }] });
    const meta = await sharp([...mockStore.values()][0]).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 1600, height: 800 });
    expect(meta.exif).toBeUndefined();
    expect(await withPhotos({ customerId, note: null })).toEqual({ customerId, note: null, photos: out.photos });
    expect(await database('audit_log').first('action', 'actor_id')).toEqual({ action: 'home_note_photo.create', actor_id: actor.id });
  });

  test('a refused caller, another customer, an archived customer or a file that is not a photo stores nothing', async () => {
    expect(await add({}, async () => ({ status: 403, error: 'Fixture refusal' }))).toMatchObject({ status: 403 });
    expect(await add({ expectedCustomerId: randomUUID() })).toMatchObject({ status: 409, code: 'customer_changed' });
    expect(await add({ data: Buffer.from('not a photo').toString('base64') })).toMatchObject({ status: 400 });
    await database('customers').update({ deleted_at: new Date() });
    expect(await add()).toMatchObject({ status: 404 });
    expect(await rows()).toEqual([]);
    expect(mockStore.size).toBe(0);
  });

  test('a visit lost while the photo uploads keeps no row and no stored object', async () => {
    let calls = 0;
    const out = await add({}, (work) => { calls += 1; return calls === 1 ? authorize(work) : Promise.resolve({ status: 403, error: 'Reassigned' }); });
    expect(out.status).toBe(403);
    expect(await rows()).toEqual([]);
    expect(mockStore.size).toBe(0);
  });

  test('a home holds a limited number of photos', async () => {
    await database('home_note_photos').insert(Array.from({ length: MAX_PHOTOS }, (_, i) => ({ customer_id: customerId, s3_key: `k${i}`, added_by_type: 'admin' })));
    expect(await add()).toMatchObject({ status: 409, code: 'too_many_photos' });
  });

  test('two uploads at once cannot pass the limit together', async () => {
    await database('home_note_photos').insert(Array.from({ length: MAX_PHOTOS - 1 }, (_, i) => ({ customer_id: customerId, s3_key: `k${i}`, added_by_type: 'admin' })));
    // As the visit route does: the customer row is already shared when the photo is counted.
    const shared = (work) => database.transaction(async (trx) => {
      await trx('customers').where({ id: customerId }).forShare().first('id');
      return work(trx, { customer_id: customerId });
    });
    const outs = await Promise.all([add({}, shared), add({}, shared), add({}, shared)]);
    expect(outs.map((out) => out.status).sort()).toEqual([200, 409, 409]);
    expect(await rows()).toHaveLength(MAX_PHOTOS);
    expect(mockStore.size).toBe(1);
  });

  test('a refused upload whose stored object cannot be deleted is queued for the clean-up job', async () => {
    require('../services/photos').deletePhoto.mockRejectedValueOnce(new Error('fixture storage down'));
    let calls = 0;
    await add({}, (work) => { calls += 1; return calls === 1 ? authorize(work) : Promise.resolve({ status: 403, error: 'Reassigned' }); });
    expect(await database('activity_log').select('action', 'metadata')).toEqual([
      { action: 'project_photo_delete_orphaned', metadata: { s3_key: [...mockStore.keys()][0] } },
    ]);
  });

  test('removing a photo queues its stored object for deletion, and never reaches another customer\'s photo', async () => {
    const { photos: [photo] } = await add();
    const [{ id: other }] = await database('customers').insert({}).returning('id');
    expect(await removePhoto({ photoId: photo.id, actor }, (work) => database.transaction((trx) => work(trx, { customer_id: other })))).toMatchObject({ status: 404 });
    expect(await removePhoto({ photoId: photo.id, actor }, authorize)).toEqual({ status: 200, photos: [] });
    const queued = await database('activity_log').first();
    expect(queued).toMatchObject({ action: 'project_photo_delete_orphaned', metadata: { s3_key: [...mockStore.keys()][0] } });
  });

  test('photos that cannot be read never take the note down with them', async () => {
    const failing = () => { throw Object.assign(new Error('fixture'), { code: '42P01' }); };
    expect(await withPhotos({ customerId, note: { body: 'Dog' } }, { conn: failing })).toEqual({ customerId, note: { body: 'Dog' } });
  });
});
