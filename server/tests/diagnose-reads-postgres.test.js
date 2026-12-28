// Saved Diagnose reads through PostgreSQL: one row a read, only its own maker can note it, and photos and row go after a year,
// but for one on a visit, which shows on the home's past visits.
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
jest.mock('../services/photos', () => ({ putPhotoBuffer: jest.fn(), deletePhoto: jest.fn(), getPhotoBuffer: jest.fn(), getViewUrl: jest.fn() }));

const knex = require('knex');
const PhotoService = require('../services/photos');
const { diagnosesByVisit, nameRead, noteRead, purgeOldReads, readsForOwner, saveRead, visitPhoto } = require('../services/diagnose-reads');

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
  const save = (visitId = null) => saveRead({ technicianId: mine, visitId, line: 'pest', photos: [{ data: 'aGk=', mimeType: 'image/jpeg' }], result });
  const row = (id) => mockPg('diagnose_reads').where({ id }).first();

  test('keeps the photo, what it showed, and what its maker tapped', async () => {
    const id = await save();
    expect(await row(id)).toMatchObject({ technician_id: mine, line: 'pest', shows: 'problem', shown: [{ slug: 'ghost-ant', answer: 'use' }], tapped: null });
    expect(PhotoService.putPhotoBuffer).toHaveBeenCalledWith((await row(id)).photo_keys[0], expect.any(Buffer), 'image/jpeg');
    expect(await noteRead({ id, technicianId: other, tapped: 'ghost-ant', seconds: 4 })).toBe(false);
    expect(await noteRead({ id, technicianId: mine, tapped: 'ghost-ant', seconds: 4.26 })).toBe(true);
    expect(await row(id)).toMatchObject({ tapped: 'ghost-ant', seconds_to_tap: '4.3' });
    await noteRead({ id, technicianId: mine, ownerSlug: 'not-sure' });
    await noteRead({ id, technicianId: mine, used: ['ghost-ant'] });
    expect((await row(id)).shown).toEqual([{ slug: 'ghost-ant', answer: 'use', used: true }]);
    expect(await noteRead({ id, technicianId: other, used: [] })).toBe(false);
    expect(await noteRead({ id, technicianId: mine, used: [] })).toBe(true);
    expect((await row(id)).shown).toEqual([{ slug: 'ghost-ant', answer: 'use', used: false }]);
    await noteRead({ id, technicianId: mine, tapped: 'pharaoh-ant' });
    expect(await row(id)).toMatchObject({ tapped: 'pharaoh-ant', owner_slug: 'not-sure' });
  });

  test('the owner reads them by service, names each one, and what he named is counted', async () => {
    PhotoService.getViewUrl.mockImplementation(async (key) => `signed:${key}`);
    const before = (await readsForOwner()).find(({ name }) => name === 'Pest') || { waiting: 0, named: 0, right: 0 };
    const [first, second] = [await save(), await save()];
    await mockPg('diagnose_reads').where({ id: first }).update({ created_at: mockPg.raw("now() + interval '1 minute'") });
    await mockPg('diagnose_reads').where({ id: second }).update({ created_at: mockPg.raw("now() + interval '2 minutes'") });
    const pest = async () => (await readsForOwner()).find(({ name }) => name === 'Pest');
    expect(await pest()).toMatchObject({ waiting: before.waiting + 2, reads: expect.arrayContaining([expect.objectContaining({ id: second, by: 'Read Test A', right: null, names: [{ slug: 'ghost-ant', name: 'Ghost Ant', used: false, opened: false }], photos: [{ id: `${second}-0`, photoUrl: expect.stringMatching(/^signed:diagnose-reads/) }] })]) });
    expect(await nameRead({ id: second, answer: 'ghost-ant' })).toEqual({ statusCode: 200, right: true });
    expect(await nameRead({ id: first, answer: 'pharaoh-ant' })).toMatchObject({ statusCode: 400 }); // not a name on that read
    expect(await pest()).toMatchObject({ waiting: before.waiting + 1, named: before.named + 1, right: before.right + 1 });
    expect((await pest()).reads[0].id).toBe(first); // still to name comes first
    expect(await nameRead({ id: first, answer: 'other' })).toEqual({ statusCode: 200, right: false });
    expect(await nameRead({ id: mine, answer: 'other' })).toMatchObject({ statusCode: 404 });
  });

  test('a read whose photos were not kept waits for no one, and still counts once he named it', async () => {
    const ids = async () => (await readsForOwner()).flatMap(({ reads }) => reads.map(({ id }) => id));
    const id = await saveRead({ technicianId: mine, visitId: null, line: 'pest', photos: [], result });
    await mockPg('diagnose_reads').where({ id }).update({ created_at: mockPg.raw("now() + interval '1 minute'") });
    expect(await ids()).not.toContain(id);
    await noteRead({ id, technicianId: mine, ownerSlug: 'ghost-ant' });
    expect(await ids()).toContain(id);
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

  async function newVisit() {
    const [{ id: customerId }] = await mockPg('customers').insert({ first_name: 'Read', last_name: 'Test', phone: '+19415550142' }).returning('id');
    const [{ id }] = await mockPg('scheduled_services').insert({ customer_id: customerId, scheduled_date: '2025-06-02', service_type: 'Pest Control Service' }).returning('id');
    return { id, customerId };
  }

  test('a visit shows what a person named: Save first, then what Use put down; one only opened has no name', async () => {
    const { id: visitId } = await newVisit();
    const nameOf = async () => (await diagnosesByVisit([visitId, null])).get(visitId);
    const id = await save(visitId);
    await noteRead({ id, technicianId: mine, tapped: 'ghost-ant', seconds: 2 });
    expect(await nameOf()).toEqual([{ id, name: null, photos: 1 }]);
    await noteRead({ id, technicianId: mine, used: ['ghost-ant'] });
    expect(await nameOf()).toEqual([{ id, name: 'Ghost Ant', photos: 1 }]);
    await noteRead({ id, technicianId: mine, ownerSlug: 'pharaoh-ant' });
    expect(await nameOf()).toEqual([{ id, name: 'Pharaoh Ant', photos: 1 }]);
    await noteRead({ id, technicianId: mine, ownerSlug: 'not-sure' });
    expect(await nameOf()).toEqual([{ id, name: null, photos: 1 }]);
    expect((await diagnosesByVisit([])).size).toBe(0);
  });

  test('a photo of a visit is found with its customer; one on no visit is never served', async () => {
    const { id: visitId, customerId } = await newVisit();
    const id = await save(visitId);
    const photo = await visitPhoto(id, 0);
    expect(photo.customerId).toBe(customerId);
    await photo.load();
    expect(PhotoService.getPhotoBuffer).toHaveBeenCalledWith((await row(id)).photo_keys[0]);
    expect(await visitPhoto(id, 1)).toBeNull();
    expect(await visitPhoto(await save(), 0)).toBeNull();
  });

  test('one on a visit stays past a year, until its visit is deleted', async () => {
    const { id: visitId } = await newVisit();
    const id = await save(visitId);
    await mockPg('diagnose_reads').where({ id }).update({ created_at: mockPg.raw("now() - interval '3 years'") });
    await purgeOldReads();
    expect(await row(id)).toBeTruthy();
    await mockPg('scheduled_services').where({ id: visitId }).del();
    await purgeOldReads();
    expect(await row(id)).toBeUndefined();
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
