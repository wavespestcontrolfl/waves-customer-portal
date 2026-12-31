// A photo assessment built from a Waves Assessment visit's own photos (Send assessment on the Complete assessment
// sheet), through PostgreSQL and the real routes: which photos the visit offers, and what a build records. The paid
// photo analysis and the photo storage are stubs; the photo re-encode, the rules and every query are real. Synthetic
// rows only, each test in a transaction that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  db.transaction = (...args) => mockPg.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  Object.defineProperty(db, 'schema', { get: () => mockPg.schema });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockRole = 'admin';
// The sign-in is a stub that names the role; the admin-only check is the real one.
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.technicianId = '11111111-2222-4333-8444-555555555555'; req.techRole = mockRole; next(); },
}));
// Photo storage: every stored photo reads as the same small real JPEG, and the calls say which keys were read.
let mockJpeg;
const mockGetPhotoBuffer = jest.fn(async () => ({ buffer: mockJpeg, contentType: 'image/jpeg' }));
jest.mock('../services/photos', () => ({
  getViewUrl: jest.fn(async (key) => `https://signed.example/${key}`),
  getPhotoBuffer: (...args) => mockGetPhotoBuffer(...args),
}));
const mockStoreFunnelPhotos = jest.fn(async () => {});
jest.mock('../utils/funnel-photos', () => ({ storeFunnelPhotos: (...args) => mockStoreFunnelPhotos(...args) }));
// The paid analysis, stubbed where the models are called: the lawn findings ladder and the pest identifier.
const mockLadder = jest.fn();
jest.mock('../services/lawn-diagnostic-analyze', () => ({
  ...jest.requireActual('../services/lawn-diagnostic-analyze'),
  runFindingsLadder: (...args) => mockLadder(...args),
}));
const mockIdentifyPest = jest.fn();
jest.mock('../services/pest-identification', () => ({
  ...jest.requireActual('../services/pest-identification'),
  identifyPest: (...args) => mockIdentifyPest(...args),
}));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const sharp = require('sharp');
const { randomUUID, createHash } = require('crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(90000);
let database;
let mockPg;
let server;
let baseUrl;
let techId;

const CUSTOMER_ADDRESS = { address_line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205' };

async function addCustomer(over = {}) {
  const id = randomUUID();
  const tag = id.slice(0, 8);
  await mockPg('customers').insert({
    id, first_name: 'Pat', last_name: 'Synthetic', phone: testPhone(),
    email: `qa-${tag}@example.test`, active: true, ...CUSTOMER_ADDRESS, ...over,
  });
  return mockPg('customers').where({ id }).first();
}
async function addVisit(customer, over = {}) {
  const [row] = await mockPg('scheduled_services').insert({
    customer_id: customer.id, scheduled_date: '2026-12-20', service_type: 'Waves Assessment', status: 'completed', ...over,
  }).returning('*');
  return row;
}
async function addRecord(visit, over = {}) {
  const [row] = await mockPg('service_records').insert({
    customer_id: visit.customer_id, scheduled_service_id: visit.id, service_date: '2026-12-20', service_type: visit.service_type, ...over,
  }).returning('*');
  return row;
}
// A photo on the visit's record, as completion leaves it.
async function addRecordPhoto(record, over = {}) {
  const [row] = await mockPg('service_photos').insert({
    service_record_id: record.id, photo_type: 'issue', s3_key: `service-photos/${randomUUID()}.jpg`, sort_order: 0, ...over,
  }).returning('*');
  return row;
}
// A photo still staged on the visit, as the photo manager leaves it before completion.
async function addStagedPhoto(visit, over = {}) {
  const [row] = await mockPg('scheduled_service_photo_staging').insert({
    scheduled_service_id: visit.id, technician_id: techId, photo_type: 'issue', s3_key: `service-photos/staged/${randomUUID()}.jpg`,
    image_sha256: randomUUID().replace(/-/g, '').repeat(2), ...over,
  }).returning('*');
  return row;
}
// A completed assessment visit with photos on its record, in the order given.
async function addVisitWithPhotos(count, visitOver = {}) {
  const customer = await addCustomer();
  const visit = await addVisit(customer, visitOver);
  const record = await addRecord(visit);
  const photos = [];
  for (let index = 0; index < count; index += 1) photos.push(await addRecordPhoto(record, { sort_order: index, caption: `Photo ${index + 1}` }));
  return { customer, visit, record, photos };
}
async function call(method, path, body) {
  const res = await fetch(`${baseUrl}/api/admin/photo-assessments/${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const visitPhotos = (visitId) => call('GET', `visit/${visitId}/photos`);
const build = (type, visitId, photoIds, extra = {}) => call('POST', type, {
  visit_photos: { scheduled_service_id: visitId, photo_ids: photoIds }, ...extra,
});
// The id a photo is offered and picked under: one identity for the stored photo, staged or on the record (a list
// the API returned already carries it).
const photoId = (row) => (row.s3_key ? createHash('sha256').update(row.s3_key).digest('hex').slice(0, 32) : row.id);
const ids = (rows) => rows.map(photoId);
const assessments = (table, customerId) => mockPg(table).where({ customer_id: customerId });
const analysisRuns = () => mockLadder.mock.calls.length + mockIdentifyPest.mock.calls.length;
// Nothing was read from storage, nothing analyzed, nothing recorded.
async function expectNothingBuilt(customerId) {
  expect(mockGetPhotoBuffer).not.toHaveBeenCalled();
  expect(analysisRuns()).toBe(0);
  expect(await assessments('lawn_diagnostics', customerId)).toEqual([]);
  expect(await assessments('pest_identifications', customerId)).toEqual([]);
}

describeDb('a photo assessment from a Waves Assessment visit (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    mockJpeg = await sharp({ create: { width: 12, height: 8, channels: 3, background: { r: 40, g: 120, b: 60 } } }).jpeg().toBuffer();
    const app = express();
    app.use(express.json());
    app.use('/api/admin/photo-assessments', require('../routes/admin-photo-assessments'));
    app.use((err, _req, res, _next) => res.status(err.status || err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    process.env.GATE_ASSESSMENT_ESTIMATE_PAGE = 'true';
    mockRole = 'admin';
    mockPg = await database.transaction();
    [{ id: techId }] = await mockPg('technicians').insert({ name: 'QA Synthetic Tech' }).returning('id');
    mockGetPhotoBuffer.mockClear();
    mockStoreFunnelPhotos.mockClear();
    mockLadder.mockReset().mockResolvedValue({
      findings: [{ name: 'Chinch bug damage', confidence: 'high', severity: 'severe' }],
      findingsSource: 'single_model', fallbackReason: null, provenance: {},
    });
    const entry = jest.requireActual('../services/pest-identification').PEST_LIBRARY.find((each) => each.slug === 'ghost-ant');
    mockIdentifyPest.mockReset().mockResolvedValue({
      ok: true,
      identification: { entry, confidence: 'high', category: 'insect', contested: false },
      perPhoto: [{ entry, confidence: 'high', category: 'insect', agreement: 'match', model_count: 2, observations: ['small pale ants'], distinguishing_features: [], alternate_slugs: [] }],
      observations: ['small pale ants'], distinguishing_features: [], alternate_slugs: [],
    });
  });
  afterEach(async () => {
    delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
    const trx = mockPg;
    mockPg = database;
    await trx.rollback();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  describe('the photos a visit offers', () => {
    test('a completed visit offers the photos on its record in their order, then any still staged, each with a signed link', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer);
      const record = await addRecord(visit);
      const second = await addRecordPhoto(record, { sort_order: 1, caption: 'Thin turf by the driveway' });
      const first = await addRecordPhoto(record, { sort_order: 0, caption: null });
      const staged = await addStagedPhoto(visit, { caption: 'Added as the visit closed' });

      const answer = await visitPhotos(visit.id);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({
        enabled: true,
        max_photos: 5,
        on_site: false,
        built: [],
        photos: [
          { id: photoId(first), caption: null, url: `https://signed.example/${first.s3_key}` },
          { id: photoId(second), caption: 'Thin turf by the driveway', url: `https://signed.example/${second.s3_key}` },
          { id: photoId(staged), caption: 'Added as the visit closed', url: `https://signed.example/${staged.s3_key}` },
        ],
      });
    });

    test('a visit still open offers its staged photos, oldest first', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer, { status: 'on_site' });
      const later = await addStagedPhoto(visit, { captured_at: new Date('2026-12-20T15:05:00Z') });
      const earlier = await addStagedPhoto(visit, { captured_at: new Date('2026-12-20T15:00:00Z') });
      const answer = await visitPhotos(visit.id);
      expect(ids(answer.body.photos)).toEqual(ids([earlier, later]));
    });

    test('only the latest record of a visit counts, and another visit\'s photos never show', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer);
      const older = await addRecord(visit, { created_at: new Date('2026-12-20T14:00:00Z') });
      await addRecordPhoto(older);
      const latest = await addRecord(visit, { created_at: new Date('2026-12-20T16:00:00Z') });
      const kept = await addRecordPhoto(latest);
      const other = await addVisitWithPhotos(2);
      await addStagedPhoto(other.visit);

      expect(ids((await visitPhotos(visit.id)).body.photos)).toEqual(ids([kept]));
    });

    test('a visit with no photos offers an empty list', async () => {
      const visit = await addVisit(await addCustomer());
      expect((await visitPhotos(visit.id)).body).toEqual({ enabled: true, photos: [], max_photos: 5, on_site: false, built: [] });
    });

    test('only a Waves Assessment visit answers: by its name, or by its catalog service', async () => {
      const customer = await addCustomer();
      // The catalog's assessment service: the seeded one where the database has it, else a synthetic one.
      const assessmentService = await mockPg('services').where({ service_key: 'lawn_inspection' }).first()
        || (await mockPg('services').insert({ service_key: 'lawn_inspection', name: 'Synthetic look' }).returning('*'))[0];
      const byCatalog = await addVisit(customer, { service_type: 'Free look', service_id: assessmentService.id });
      const lawnVisit = await addVisit(customer, { service_type: 'Lawn Care' });
      await addRecordPhoto(await addRecord(lawnVisit));

      expect((await visitPhotos(byCatalog.id)).status).toBe(200);
      expect(await visitPhotos(lawnVisit.id)).toEqual({ status: 404, body: { error: 'Visit not found' } });
      expect(await visitPhotos(randomUUID())).toEqual({ status: 404, body: { error: 'Visit not found' } });
      expect(await visitPhotos('not-a-visit-id')).toEqual({ status: 404, body: { error: 'Visit not found' } });
    });

    test('a lawn build reads the sod saved for the home it is at, and never writes to the record', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      const laid = etDateString(addETDays(new Date(), -20));
      await mockPg('property_preferences').insert({ customer_id: customer.id, sod_laid_on: laid, sod_covers: 'part', sod_area: 'front yard' });
      const before = await mockPg('property_preferences').where({ customer_id: customer.id }).first();
      expect((await build('lawn', visit.id, ids(photos))).status).toBe(201);
      const { background } = mockLadder.mock.calls.at(-1)[0];
      expect(background.sod).toEqual({ laid_on: laid, days_since: 20, covers: 'part', area: 'front yard', still_rooting: true, recorded: 'profile' });
      const stored = await mockPg('lawn_diagnostics').where({ customer_id: customer.id }).first('report_contract');
      expect(stored.report_contract.new_sod).toEqual(background.sod);
      expect(await mockPg('property_preferences').where({ customer_id: customer.id }).first()).toEqual(before);
    });

    test('with no visit, the saved sod counts only for a customer proven to have one home', async () => {
      const { resolveAssessmentSod } = require('../services/lawn-assessment-background');
      const laid = etDateString(addETDays(new Date(), -20));
      const sodOf = async (over, more = async () => {}) => {
        const customer = await addCustomer(over);
        await mockPg('property_preferences').insert({ customer_id: customer.id, sod_laid_on: laid, sod_covers: 'part' });
        await more(customer);
        return (await resolveAssessmentSod({ customerId: customer.id })).sod;
      };
      const elsewhere = { address_line1: '900 Other Test Way', city: 'Venice', zip: '34285' };
      expect(await sodOf()).toMatchObject({ laid_on: laid, recorded: 'profile' });
      expect(await sodOf({ has_multi_home: true })).toBeNull();
      expect(await sodOf({}, (c) => mockPg('customer_properties').insert({ customer_id: c.id, state: 'FL', ...elsewhere }))).toBeNull();
      expect(await sodOf({}, (c) => addVisit(c, {
        service_address_line1: elsewhere.address_line1, service_address_city: elsewhere.city, service_address_zip: elsewhere.zip,
      }))).toBeNull();
    });

    test('says whether the technician is on site, and lists what this visit already built so nothing is paid for twice', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1, { status: 'on_site' });
      const read = async () => { const { on_site: onSite, built } = (await visitPhotos(visit.id)).body; return { onSite, built }; };
      expect(await read()).toEqual({ onSite: true, built: [] });

      // Not this visit's: a later assessment visit to the same home, and one staff uploaded.
      const later = await addVisit(customer, { status: 'on_site' });
      expect((await build('lawn', later.id, ids([await addStagedPhoto(later)]))).status).toBe(201);
      await mockPg('lawn_diagnostics').insert({ mode: 'prospect', status: 'analyzed', source: 'admin', customer_id: customer.id, report_contract: '{}' });
      expect((await read()).built).toEqual([]);

      const built = await build('lawn', visit.id, ids(photos));
      expect((await read()).built).toEqual([{ type: 'lawn', id: built.body.id }]);
      await mockPg('scheduled_services').where({ id: visit.id }).update({ status: 'completed' });
      expect(await read()).toEqual({ onSite: false, built: [{ type: 'lawn', id: built.body.id }] });
      // Archived: staff threw it away, so another can be built.
      await mockPg('lawn_diagnostics').where({ id: built.body.id }).update({ status: 'archived' });
      expect((await read()).built).toEqual([]);
    });

    test('with the switch off the read says so and offers nothing', async () => {
      const { visit } = await addVisitWithPhotos(2);
      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
      expect(await visitPhotos(visit.id)).toEqual({ status: 200, body: { enabled: false } });
    });

    test("a technician finds no photos and builds nothing on a visit that is not theirs", async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(2);
      mockRole = 'technician';
      expect((await visitPhotos(visit.id)).status).toBe(404);
      expect((await build('lawn', visit.id, ids(photos))).status).toBe(404);
      await expectNothingBuilt(customer.id);
    });
  });

  describe('building the assessment', () => {
    test('a lawn assessment is built from the picked photos and recorded for the visit\'s customer at the visit\'s address', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer, {
        service_address_line1: '77 Stamped Way', service_address_city: 'Venice', service_address_state: 'FL', service_address_zip: '34285',
      });
      const record = await addRecord(visit);
      const [one, two, three] = [await addRecordPhoto(record, { sort_order: 0 }), await addRecordPhoto(record, { sort_order: 1 }), await addRecordPhoto(record, { sort_order: 2 })];

      const built = await build('lawn', visit.id, ids([three, one]));
      expect(built.status).toBe(201);
      expect(built.body).toEqual({ success: true, id: expect.any(String), type: 'lawn' });

      // Exactly the picked photos were read, in the order picked, and analyzed as JPEGs.
      expect(mockGetPhotoBuffer.mock.calls.map(([key]) => key)).toEqual([three.s3_key, one.s3_key]);
      expect(mockGetPhotoBuffer.mock.calls.flat()).not.toContain(two.s3_key);
      const [{ photos: analyzed }] = mockLadder.mock.calls[0];
      expect(analyzed).toHaveLength(2);
      for (const photo of analyzed) {
        expect(photo.mimeType).toBe('image/jpeg');
        expect(Buffer.from(photo.data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
      }

      const [row] = await assessments('lawn_diagnostics', customer.id);
      expect(row).toMatchObject({
        id: built.body.id,
        source: 'visit',
        mode: 'prospect',
        status: 'analyzed',
        customer_id: customer.id,
        lead_id: null,
        address_snapshot: { line1: '77 Stamped Way', city: 'Venice', state: 'FL', zip: '34285' },
        contact_snapshot: { first_name: 'Pat', last_name: 'Synthetic', email: customer.email, phone: customer.phone },
      });
      expect(mockStoreFunnelPhotos).toHaveBeenCalledWith(expect.objectContaining({ table: 'lawn_diagnostic_photos', rowId: row.id, photos: analyzed }));
    });

    test('a visit with no address of its own records the customer\'s address', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      expect((await build('lawn', visit.id, ids(photos))).status).toBe(201);
      const [row] = await assessments('lawn_diagnostics', customer.id);
      expect(row.address_snapshot).toEqual({ line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205' });
    });

    test('an address or another customer in the request never replaces the visit\'s own', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      const stranger = await addCustomer({ first_name: 'Sam' });

      const other = await build('lawn', visit.id, ids(photos), { customer_id: stranger.id });
      expect(other).toEqual({ status: 400, body: { error: 'customer_id does not match the selected photos’ customer' } });
      expect(analysisRuns()).toBe(0);
      expect(await assessments('lawn_diagnostics', customer.id)).toEqual([]);
      expect(await assessments('lawn_diagnostics', stranger.id)).toEqual([]);

      const built = await build('lawn', visit.id, ids(photos), { address: { line1: '9 Elsewhere Rd', city: 'Tampa', state: 'FL', zip: '33601' } });
      expect(built.status).toBe(201);
      const [row] = await assessments('lawn_diagnostics', customer.id);
      expect(row.address_snapshot).toEqual({ line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205' });
    });

    test('a pest report is built the same way', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(2);
      const built = await build('pest', visit.id, ids(photos));
      expect(built).toEqual({ status: 201, body: { success: true, id: expect.any(String), type: 'pest' } });
      expect(mockIdentifyPest.mock.calls[0][0]).toHaveLength(2);
      const [row] = await assessments('pest_identifications', customer.id);
      expect(row).toMatchObject({ id: built.body.id, source: 'visit', customer_id: customer.id, species_slug: 'ghost-ant' });
    });

    test('a staged photo of the visit can be picked too', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer, { status: 'on_site' });
      const staged = await addStagedPhoto(visit);
      expect((await build('lawn', visit.id, ids([staged]))).status).toBe(201);
      expect(mockGetPhotoBuffer.mock.calls.map(([key]) => key)).toEqual([staged.s3_key]);
    });

    // The sheet lists the photos once and keeps what it listed. Completion (or the visit's own photo list) then
    // promotes the staged photos: each becomes a new row on the visit's record and its staged row is deleted.
    test('a photo picked while staged still builds after it is promoted to the visit\'s record', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer, { status: 'on_site' });
      const staged = await addStagedPhoto(visit);
      const [listed] = (await visitPhotos(visit.id)).body.photos;

      const record = await addRecord(visit);
      const { promoteStagedServicePhotos } = jest.requireActual('../services/service-photos');
      const [promoted] = await promoteStagedServicePhotos({ scheduledServiceId: visit.id, serviceRecordId: record.id, knex: mockPg });
      // The promotion really replaced the row: a new id, the staged row gone, the same stored photo.
      expect(promoted.id).not.toBe(staged.id);
      expect(await mockPg('scheduled_service_photo_staging').where({ scheduled_service_id: visit.id })).toEqual([]);
      expect(promoted.s3_key).toBe(staged.s3_key);

      // The photo is offered under the id it had before, and the pick made before the promotion still builds.
      expect(ids((await visitPhotos(visit.id)).body.photos)).toEqual([listed.id]);
      expect((await build('lawn', visit.id, [listed.id])).status).toBe(201);
      expect(mockGetPhotoBuffer.mock.calls.map(([key]) => key)).toEqual([staged.s3_key]);
    });

    test('a photo seen both staged and on the record (a promotion between the two reads) is offered once', async () => {
      const customer = await addCustomer();
      const visit = await addVisit(customer);
      const record = await addRecord(visit);
      const staged = await addStagedPhoto(visit, { caption: 'Staged copy' });
      await addRecordPhoto(record, { s3_key: staged.s3_key, caption: 'On the record' });
      const { photos } = (await visitPhotos(visit.id)).body;
      expect(photos).toEqual([{ id: photoId(staged), caption: 'On the record', url: `https://signed.example/${staged.s3_key}` }]);
    });

    test('a row id is not a photo id: a pick by the row\'s own id is refused', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      const refused = await build('lawn', visit.id, [photos[0].id]);
      expect(refused).toEqual({ status: 400, body: { error: 'One of the photos is not on this visit — reopen the visit and try again.' } });
      await expectNothingBuilt(customer.id);
    });

    test('a photo from another visit is refused, and nothing is read or analyzed', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      const other = await addVisitWithPhotos(1);
      const refused = await build('lawn', visit.id, ids([photos[0], other.photos[0]]));
      expect(refused).toEqual({ status: 400, body: { error: 'One of the photos is not on this visit — reopen the visit and try again.' } });
      await expectNothingBuilt(customer.id);
      await expectNothingBuilt(other.customer.id);
    });

    test('no photos, more than five, or uploads mixed in are refused before anything is read', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(6);
      expect(await build('lawn', visit.id, [])).toEqual({ status: 400, body: { error: 'At least one photo is required' } });
      expect(await build('lawn', visit.id, ids(photos))).toEqual({ status: 400, body: { error: 'At most 5 photos per assessment' } });
      const mixed = await build('lawn', visit.id, ids([photos[0]]), { photos: [{ data: 'aGVsbG8=', mimeType: 'image/jpeg' }] });
      expect(mixed).toEqual({ status: 400, body: { error: 'An assessment from a visit uses only that visit’s photos.' } });
      await expectNothingBuilt(customer.id);
    });

    test('the same photo picked twice is read once', async () => {
      const { visit, photos } = await addVisitWithPhotos(1);
      expect((await build('lawn', visit.id, ids([photos[0], photos[0]]))).status).toBe(201);
      expect(mockGetPhotoBuffer).toHaveBeenCalledTimes(1);
    });

    test('a visit that is not a Waves Assessment, or is unknown, builds nothing', async () => {
      const customer = await addCustomer();
      const lawnVisit = await addVisit(customer, { service_type: 'Lawn Care' });
      const photo = await addRecordPhoto(await addRecord(lawnVisit));
      expect(await build('lawn', lawnVisit.id, ids([photo]))).toEqual({ status: 404, body: { error: 'Visit not found' } });
      expect(await build('lawn', randomUUID(), ids([photo]))).toEqual({ status: 404, body: { error: 'Visit not found' } });
      expect((await call('POST', 'lawn', { visit_photos: 'nope' })).status).toBe(400);
      await expectNothingBuilt(customer.id);
    });

    test('a photo that cannot be read from storage stops the build before the analysis', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(2);
      mockGetPhotoBuffer.mockRejectedValueOnce(new Error('NoSuchKey'));
      const failed = await build('lawn', visit.id, ids(photos));
      expect(failed).toEqual({ status: 502, body: { error: 'Could not fetch the photo from storage — try again in a moment.' } });
      expect(analysisRuns()).toBe(0);
      expect(await assessments('lawn_diagnostics', customer.id)).toEqual([]);
    });

    test('with the switch off a build from a visit is refused, and an ordinary upload still records as admin', async () => {
      const { customer, visit, photos } = await addVisitWithPhotos(1);
      delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;

      const refused = await build('lawn', visit.id, ids(photos));
      expect(refused).toEqual({ status: 403, body: { error: 'Sending an assessment from a visit is not turned on yet.', code: 'GATE_DARK' } });
      await expectNothingBuilt(customer.id);

      const upload = await call('POST', 'lawn', { photos: [{ data: mockJpeg.toString('base64'), mimeType: 'image/jpeg' }], customer_id: customer.id });
      expect(upload.status).toBe(201);
      const [row] = await assessments('lawn_diagnostics', customer.id);
      expect(row).toMatchObject({ source: 'admin', address_snapshot: null });
    });
  });
});
