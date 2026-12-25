// Pest ID photos through PostgreSQL: who may write, the location data dropped, the privacy check, and nothing on a technician's
// screen before the owner approves it. Needs a migrated database (the Database suite in CI). Every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockPg;
const mockStored = new Map();
const mockViewer = { role: 'admin', email: 'contact@wavespestcontrol.com', id: null };

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({
  putPhotoBuffer: jest.fn(async (key, bytes) => { mockStored.set(key, bytes); return key; }),
  deletePhoto: jest.fn(async (key) => { mockStored.delete(key); }),
  getViewUrl: jest.fn(async (key) => `https://photos.example/${key}`),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { techRole: mockViewer.role, technicianId: mockViewer.id, technician: { email: mockViewer.email } }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
}));

const express = require('express');
const knex = require('knex');
const sharp = require('sharp');
const PhotoService = require('../services/photos');
const catalog = require('../services/species-catalog');
const { approvedPhotosOf, guidePhotos } = require('../services/pest-id-photos');
const { fieldChecksForSpecies } = require('../services/species-field-checks');
const migration = require('../models/migrations/20261222060000_pest_id_photos');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
const FIELDS = { subject: 'chinch-bug', caption: 'Adult on a blade' };

describeDb('Pest ID photos (PostgreSQL)', () => {
  let database;
  let server;
  let picture;
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    picture = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#3a7' } })
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } }).jpeg().toBuffer();
    const app = express().use(express.json()).use('/p', require('../routes/admin-protocols'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => {
    jest.clearAllMocks(); mockStored.clear();
    mockPg = await database.transaction();
    Object.assign(mockViewer, { role: 'admin', email: 'contact@wavespestcontrol.com' });
  });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function call(method, path, fields, photo) {
    let body;
    if (fields) {
      body = new FormData();
      Object.entries(fields).forEach(([key, value]) => body.append(key, value));
      if (photo) body.append('photo', new Blob([photo]), 'photo.jpg');
    }
    const res = await fetch(`http://127.0.0.1:${server.address().port}/p${path}`, { method, body });
    return { status: res.status, ...(await res.json()) };
  }
  const add = (fields = {}, photo = picture) => call('POST', '/pest-photos', { ...FIELDS, privacy_confirmed: 'true', ...fields }, photo);
  const approve = (id) => call('POST', `/pest-photos/${id}/approve`);

  test('a saved photo waits: technicians see it, with the entry\'s own facts, only after approval', async () => {
    const { status, photo } = await add();
    expect(status).toBe(201);
    expect((await call('GET', '/photos')).photos).toEqual([]);
    expect(await approvedPhotosOf('chinch-bug')).toEqual([]);
    expect((await call('GET', '/pest-photos')).photos).toMatchObject([{ id: photo.id, approved: false }]);
    expect((await approve(photo.id)).status).toBe(200);
    expect(await approvedPhotosOf('chinch-bug')).toMatchObject([{ id: photo.id, subject: 'chinch-bug' }]);
    expect(await approvedPhotosOf('big-eyed-bug')).toEqual([]);
    const [card] = (await call('GET', '/photos?line=lawn')).photos;
    const entry = catalog.getEntry('chinch-bug');
    expect(card).toMatchObject({ name: entry.common_name, looksLike: entry.traits, handCheck: fieldChecksForSpecies('chinch-bug').join(' '), fieldNotes: entry.tech_notes, caption: 'Adult on a blade' });
    expect(card.confusedWith).toEqual([expect.objectContaining({ subject: 'big-eyed-bug', difference: entry.look_alikes[0].difference })]);
    expect((await call('GET', '/photos?line=pest')).photos).toEqual([]);
  });

  test('a look-alike of another line still brings its picture to a lawn SOP, and one unreadable picture costs only itself', async () => {
    const { photo } = await add();
    const pair = await add({ subject: 'big-eyed-bug', caption: 'Wide head' });
    await approve(photo.id); await approve(pair.photo.id);
    const lawn = (await call('GET', '/photos?line=lawn')).photos;
    expect(lawn.map((card) => card.subject)).toEqual(['chinch-bug']);
    expect(lawn[0].confusedWith[0]).toMatchObject({ subject: 'big-eyed-bug', caption: 'Wide head', photoUrl: expect.stringContaining('pest-id-photos/') });
    PhotoService.getViewUrl.mockRejectedValueOnce(new Error('signing down'));
    expect((await call('GET', '/photos')).photos).toHaveLength(1);
  });

  test('a photo whose record cannot be saved does not stay in storage', async () => {
    mockViewer.id = '99999999-9999-4999-8999-999999999999'; // no such staff row, so the insert is refused
    try {
      expect((await add()).status).toBe(500);
      expect(PhotoService.putPhotoBuffer).toHaveBeenCalled();
      expect(mockStored.size).toBe(0);
    } finally { mockViewer.id = null; }
  });

  test('a how-to picture shows on its guide only, never in the ID guide', async () => {
    const { photo } = await add({ subject: 'guide:spray' });
    await approve(photo.id);
    expect((await call('GET', '/photos')).photos).toEqual([]);
    expect(await guidePhotos('guide:spray')).toMatchObject([{ id: photo.id, caption: 'Adult on a blade' }]);
    expect(await guidePhotos('guide:spreader')).toEqual([]);
  });

  test('links to our protocols only when they name it', async () => {
    expect((await add()).photo.protocolTerm).toMatch(/chinch/);
    expect((await add({ subject: 'doveweed' })).photo.protocolTerm).toBeNull();
    // The live lawn program, not the retired one, and never a list the Field Reference does not show.
    const gate = jest.spyOn(require('../config/feature-gates'), 'lawnV13Live').mockReturnValue(true);
    try {
      expect((await add({ subject: 'gray-leaf-spot' })).photo.protocolTerm).toBe('gray leaf spot');
      expect((await add({ subject: 'magnesium-deficiency-turf' })).photo.protocolTerm).toBeNull();
      expect((await add({ subject: 'iron-deficiency-turf' })).photo.protocolTerm).toBeNull(); // only the shrub and palm programs treat iron
    } finally { gate.mockRestore(); }
  });

  test('links to the step of our protocols that says it', async () => {
    const linkOf = async (subject) => (await add({ subject })).photo.protocol;
    expect(await linkOf('ghost-ant')).toEqual({ program: 'pest', visit: 3 });
    expect(await linkOf('mud-dauber')).toEqual({ program: 'field_nonchemical', visit: 1 }); // a step comes before another program's note
    expect(await linkOf('raccoon')).toEqual({ program: 'rodent' }); // only a note says it, so every step does
    expect(await linkOf('doveweed')).toBeNull();
    // A step a month: this month when its SOP says it, else the next month that does.
    const gate = jest.spyOn(require('../config/feature-gates'), 'lawnV13Live').mockReturnValue(true);
    try {
      expect(await linkOf('gray-leaf-spot')).toEqual({ program: 'lawn', month: new Date().toLocaleString('en-US', { month: 'short', timeZone: 'America/New_York' }) });
      expect(await linkOf('anthracnose')).toEqual({ program: 'tree_shrub', month: 'Feb' });
    } finally { gate.mockRestore(); }
  });

  test('location data is dropped before the photo is stored', async () => {
    expect((await sharp(picture).metadata()).exif).toBeDefined();
    await add();
    const [stored] = mockStored.values();
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
  });

  test.each([
    ['no privacy check', { privacy_confirmed: 'false' }, /no face, plate/],
    ['something that is not in Pest ID', { subject: 'clean-truck' }, /what the photo shows/],
  ])('refuses %s and stores nothing', async (_name, fields, message) => {
    expect(await add(fields)).toMatchObject({ status: 400, error: expect.stringMatching(message) });
    expect(mockStored.size).toBe(0);
  });

  test('refuses a save with no photo', async () => {
    expect(await add({}, null)).toMatchObject({ status: 400, error: 'Add a photo' });
  });

  test('suggests the entry Photo ID named, and nothing for a name it does not know', async () => {
    expect((await call('GET', '/pest-photos/subjects?name=Ghost%20Ants')).suggested).toBe('ghost-ant');
    const none = await call('GET', '/pest-photos/subjects?name=Example%20nothing');
    expect(none.suggested).toBe('');
    expect(none.subjects.length).toBeGreaterThan(300);
  });

  test('only the owner writes; another admin reads the list; a technician does not', async () => {
    const { photo } = await add();
    Object.assign(mockViewer, { email: 'office@example.com' });
    expect((await call('GET', '/pest-photos')).canDecide).toBe(false);
    expect((await add()).status).toBe(403);
    expect((await approve(photo.id)).status).toBe(403);
    expect((await call('DELETE', `/pest-photos/${photo.id}`)).status).toBe(403);
    Object.assign(mockViewer, { role: 'technician' });
    expect((await call('GET', '/pest-photos')).status).toBe(403);
    expect((await call('GET', '/photos')).photos).toEqual([]);
  });

  test('removing a photo deletes it; a failed delete leaves it off screens and ready to try again', async () => {
    const { photo } = await add();
    await approve(photo.id);
    PhotoService.deletePhoto.mockRejectedValueOnce(new Error('storage down'));
    expect((await call('DELETE', `/pest-photos/${photo.id}`)).status).toBe(500);
    expect((await call('GET', '/photos')).photos).toEqual([]);
    expect((await call('DELETE', `/pest-photos/${photo.id}`)).status).toBe(200);
    expect(mockStored.size).toBe(0);
    expect((await call('GET', '/pest-photos')).photos).toEqual([]);
  });

  test('an approval made while a photo is being deleted does not bring it back', async () => {
    const { photo } = await add();
    PhotoService.deletePhoto.mockImplementationOnce(async () => { await approve(photo.id); });
    expect((await call('DELETE', `/pest-photos/${photo.id}`)).status).toBe(200);
    expect((await call('GET', '/pest-photos')).photos).toEqual([]);
  });

  test('the April cards have no photo, so nobody sees them; the database refuses to approve one', async () => {
    await mockPg('protocol_photos').insert({ name: 'April card', category: 'pest_id' });
    expect((await call('GET', '/photos')).photos).toEqual([]);
    await expect(mockPg.transaction((trx) => trx('protocol_photos').where({ name: 'April card' }).update({ approved_at: new Date() }))).rejects.toMatchObject({ code: '23514' });
  });

  test('down removes only what this migration added', async () => {
    await migration.down(mockPg);
    expect(await mockPg.schema.hasColumn('protocol_photos', 'photo_key')).toBe(false);
    expect(await mockPg.schema.hasColumn('protocol_photos', 'description')).toBe(true);
    await migration.up(mockPg);
  });
});
