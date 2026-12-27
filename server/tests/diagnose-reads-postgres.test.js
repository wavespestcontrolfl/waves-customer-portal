// Saved Diagnose reads through PostgreSQL: one row a read, only its own maker can note it, and photos and row go after a year.
// Needs a migrated database (the Database suite in CI). Every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
let mockPg;
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(), deletePhoto: jest.fn() }));

const knex = require('knex');
const PhotoService = require('../services/photos');
const { noteRead, purgeOldReads, saveRead } = require('../services/diagnose-reads');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

describeDb('saved Diagnose reads (PostgreSQL)', () => {
  let database;
  let mine;
  let other;
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    jest.resetAllMocks();
    mockPg = await database.transaction();
    [mine, other] = (await mockPg('technicians').insert([{ name: 'Read Test A' }, { name: 'Read Test B' }]).returning('id')).map(({ id }) => id);
  });
  afterEach(() => mockPg.rollback());
  afterAll(() => database.destroy());

  const result = { shows: 'problem', open: null, rows: [{ slug: 'ghost-ant', answer: { answer: 'use', use: {} } }] };
  const save = () => saveRead({ technicianId: mine, visitId: null, line: 'pest', photos: [{ data: 'aGk=', mimeType: 'image/jpeg' }], result });
  const row = (id) => mockPg('diagnose_reads').where({ id }).first();

  test('keeps the photo, what it showed, and what its maker tapped', async () => {
    const id = await save();
    expect(await row(id)).toMatchObject({ technician_id: mine, line: 'pest', shows: 'problem', shown: [{ slug: 'ghost-ant', answer: 'use' }], tapped: null });
    expect(PhotoService.putPhotoBuffer).toHaveBeenCalledWith((await row(id)).photo_keys[0], expect.any(Buffer), 'image/jpeg');
    expect(await noteRead({ id, technicianId: other, tapped: 'ghost-ant', seconds: 4 })).toBe(false);
    expect(await noteRead({ id, technicianId: mine, tapped: 'ghost-ant', seconds: 4.26 })).toBe(true);
    expect(await row(id)).toMatchObject({ tapped: 'ghost-ant', seconds_to_tap: '4.3' });
    await noteRead({ id, technicianId: mine, ownerSlug: 'not-sure' });
    const [first, second] = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
    await noteRead({ id, technicianId: mine, usedProductId: first });
    expect(await noteRead({ id, technicianId: mine, undoneProductId: second })).toBe(false);
    expect(await row(id)).toMatchObject({ used_product_id: first });
    expect(await noteRead({ id, technicianId: mine, undoneProductId: first })).toBe(true);
    expect(await row(id)).toMatchObject({ used_product_id: null });
    await noteRead({ id, technicianId: mine, tapped: 'pharaoh-ant' });
    expect(await row(id)).toMatchObject({ tapped: 'pharaoh-ant', owner_slug: 'not-sure' });
  });

  test('a photo that would not store saves nothing and takes back what did', async () => {
    PhotoService.putPhotoBuffer.mockRejectedValue(new Error('no'));
    expect(await save()).toBeNull();
    expect(PhotoService.deletePhoto).toHaveBeenCalledTimes(1);
    expect(await mockPg('diagnose_reads').where({ technician_id: mine })).toEqual([]);
  });

  test('a photo that would not store or delete keeps the row that names it, for the sweep', async () => {
    PhotoService.putPhotoBuffer.mockRejectedValue(new Error('no'));
    PhotoService.deletePhoto.mockRejectedValue(new Error('no'));
    expect(await save()).toBeNull();
    expect((await mockPg('diagnose_reads').where({ technician_id: mine }).first()).photo_keys).toHaveLength(1);
  });

  test('a year old goes with its photos; a newer one, and one whose photo would not delete, stay', async () => {
    const [old, stuck, fresh] = [await save(), await save(), await save()];
    await mockPg('diagnose_reads').whereIn('id', [old, stuck]).update({ created_at: mockPg.raw("now() - interval '366 days'") });
    const [stuckKey] = (await row(stuck)).photo_keys;
    PhotoService.deletePhoto.mockImplementation(async (key) => { if (key === stuckKey) throw new Error('no'); });
    expect(await purgeOldReads()).toBe(1);
    expect(await row(old)).toBeUndefined();
    expect(await row(stuck)).toBeTruthy();
    expect(await row(fresh)).toBeTruthy();
  });
});
