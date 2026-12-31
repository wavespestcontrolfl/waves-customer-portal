// A technician analyzing photos a customer texted, and reading the result, through PostgreSQL and the real routes:
// which customers, which routes, and what the answer carries. The paid analysis and the photo storage are stubs; the
// admin check, the customer rule and every query are real. Synthetic rows only, each test in a transaction that is
// rolled back. Skips without DATABASE_URL (CI runs it against the migrated database).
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
let mockLogin;
// The sign-in is a stub that names the login; the role checks are the real ones.
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockLogin); next(); },
}));
const mockEmail = jest.fn(async () => ({ ok: true }));
jest.mock('../services/assessment-report-email', () => ({ sendAssessmentReportEmail: (...args) => mockEmail(...args) }));
let mockJpeg;
const mockGetPhotoBuffer = jest.fn(async () => ({ buffer: mockJpeg, contentType: 'image/jpeg' }));
jest.mock('../services/photos', () => ({
  getViewUrl: jest.fn(async (key) => `https://signed.example/${key}`),
  getPhotoBuffer: (...args) => mockGetPhotoBuffer(...args),
}));
jest.mock('../utils/funnel-photos', () => ({ storeFunnelPhotos: jest.fn(async () => {}) }));
const mockLadder = jest.fn();
jest.mock('../services/lawn-diagnostic-analyze', () => ({
  ...jest.requireActual('../services/lawn-diagnostic-analyze'),
  runFindingsLadder: (...args) => mockLadder(...args),
}));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const sharp = require('sharp');
const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(90000);
let database;
let mockPg;
let server;
let baseUrl;
let techId;

async function addCustomer({ onRoute }) {
  const id = randomUUID();
  await mockPg('customers').insert({
    id, first_name: 'Pat', last_name: 'Synthetic', email: `qa-${id.slice(0, 8)}@example.test`, active: true,
    phone: testPhone(),
    address_line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205',
  });
  if (onRoute) {
    await mockPg('scheduled_services').insert({
      customer_id: id, technician_id: techId, scheduled_date: etDateString(), service_type: 'Lawn Care', status: 'confirmed',
    });
  }
  return id;
}
// A photo this customer (or, with null, an unknown number) texted.
async function addTextedPhoto(customerId) {
  const key = `sms-media/inbound/${randomUUID()}.jpg`;
  const [conversation] = await mockPg('conversations').insert({ customer_id: customerId, channel: 'sms', unknown_contact: !customerId }).returning('id');
  const [message] = await mockPg('messages').insert({
    conversation_id: conversation.id, channel: 'sms', direction: 'inbound', author_type: 'customer', body: '',
    media: JSON.stringify([{ key, contentType: 'image/jpeg' }]),
  }).returning('id');
  return { message_id: message.id, key };
}
async function call(method, path, body) {
  const res = await fetch(`${baseUrl}/api/admin/photo-assessments${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const analyze = (body) => call('POST', '/lawn', body);
const signIn = (role, officeMessages = false) => {
  mockLogin = { technicianId: techId, techRole: role, technician: { id: techId, role, can_use_office_messages: officeMessages } };
};
function expectNothingSpent() {
  expect(mockGetPhotoBuffer).not.toHaveBeenCalled();
  expect(mockLadder).not.toHaveBeenCalled();
}

describeDb('photo assessments for a technician (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && url.pathname === '/waves_test';
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !(privateQa || ciTest)) throw new Error('refusing: not a private QA database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockJpeg = await sharp({ create: { width: 12, height: 8, channels: 3, background: { r: 40, g: 120, b: 60 } } }).jpeg().toBuffer();
    const app = express();
    app.use(express.json());
    app.use('/api/admin/photo-assessments', require('../routes/admin-photo-assessments'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    mockPg = await database.transaction();
    [{ id: techId }] = await mockPg('technicians').insert({ name: 'QA Synthetic Tech' }).returning('id');
    signIn('technician');
    mockEmail.mockClear();
    mockGetPhotoBuffer.mockClear();
    mockLadder.mockReset().mockResolvedValue({
      findings: [{ name: 'Chinch bug damage', confidence: 'high', severity: 'severe' }],
      findingsSource: 'single_model', fallbackReason: null, provenance: {},
    });
  });
  afterEach(async () => {
    const trx = mockPg;
    mockPg = database;
    await trx.rollback();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('analyzes a photo from a customer on their route, and reads the result, offered to send but with no link or edits', async () => {
    const customerId = await addCustomer({ onRoute: true });
    // A technician keeps the standard analysis while the office gets photo cards.
    const lawnCards = require('../services/lawn-cards');
    const spies = [jest.spyOn(lawnCards, 'cardsApply').mockReturnValue(true), jest.spyOn(lawnCards, 'runLawnCards').mockResolvedValue(null)];
    const made = await analyze({ message_photos: [await addTextedPhoto(customerId)], customer_id: customerId, photoCards: true });
    expect(made.status).toBe(201);
    expect(spies[1]).not.toHaveBeenCalled();
    spies.forEach((spy) => spy.mockRestore());

    const read = await call('GET', `/lawn/${made.body.id}`);
    expect(read.status).toBe(200);
    expect(read.body.customer_preview).toBeTruthy();
    expect(read.body).toMatchObject({ lead: null, edits: null, assessment: { can_release: true, report_url: null } });

    signIn('admin');
    expect((await call('GET', `/lawn/${made.body.id}`)).body.assessment.can_release).toBe(true);
  });

  test.each([
    ['a customer off their route', async () => { const id = await addCustomer({ onRoute: false }); return { message_photos: [await addTextedPhoto(id)], customer_id: id }; }],
    ['another customer\'s photo named as their own customer\'s', async () => ({
      message_photos: [await addTextedPhoto(await addCustomer({ onRoute: false }))], customer_id: await addCustomer({ onRoute: true }),
    })],
    ['a photo from an unknown number', async () => ({ message_photos: [await addTextedPhoto(null)] })],
    ['a text that does not exist', async () => ({ message_photos: [{ message_id: randomUUID(), key: 'sms-media/inbound/x.jpg' }] })],
  ])('refuses %s before a photo is read or paid for', async (_name, request) => {
    expect((await analyze(await request())).status).toBe(404);
    expectNothingSpent();
  });

  test('refuses photos that were not texted, and cannot link a lead', async () => {
    const customerId = await addCustomer({ onRoute: true });
    expect((await analyze({ photos: [{ data: 'x' }], customer_id: customerId })).status).toBe(403);
    expectNothingSpent();
    const made = await analyze({ message_photos: [await addTextedPhoto(customerId)], lead_id: randomUUID() });
    expect(made.status).toBe(201);
    expect(await mockPg('lawn_diagnostics').where({ id: made.body.id }).first('lead_id', 'customer_id')).toEqual({ lead_id: null, customer_id: customerId });
  });

  test('reads no other customer\'s assessment, unless they may text every customer', async () => {
    const customerId = await addCustomer({ onRoute: false });
    signIn('admin');
    const { body: { id } } = await analyze({ message_photos: [await addTextedPhoto(customerId)] });
    const { body: { id: unlinked } } = await analyze({ message_photos: [await addTextedPhoto(null)] });

    signIn('technician');
    expect((await call('GET', `/lawn/${id}`)).status).toBe(404);
    signIn('technician', true);
    expect((await call('GET', `/lawn/${id}`)).status).toBe(200);
    expect((await call('GET', `/lawn/${unlinked}`)).status).toBe(404);
  });

  test('sends the report to a customer on their route, only at the address on file', async () => {
    const customerId = await addCustomer({ onRoute: true });
    const { email } = await mockPg('customers').where({ id: customerId }).first('email');
    const { body: { id } } = await analyze({ message_photos: [await addTextedPhoto(customerId)], customer_id: customerId });

    expect((await call('POST', `/lawn/${id}/send-report`, { email: 'someone-else@example.test' })).status).toBe(400);
    expect(mockEmail).not.toHaveBeenCalled();
    expect((await mockPg('lawn_diagnostics').where({ id }).first('report_token')).report_token).toBeNull();

    expect(await call('POST', `/lawn/${id}/send-report`, { email })).toMatchObject({ status: 200, body: { sent: true } });
    expect(mockEmail).toHaveBeenCalledTimes(1);
    expect(mockEmail.mock.calls[0][0]).toMatchObject({ to: email, recipientType: 'customer', recipientId: customerId });

    signIn('admin');
    expect((await call('POST', `/lawn/${id}/send-report`, { email: 'someone-else@example.test' })).status).toBe(200);
    expect(mockEmail.mock.calls[1][0].to).toBe('someone-else@example.test');
  });

  test('sends nothing for a customer off their route, even with office messages on', async () => {
    const customerId = await addCustomer({ onRoute: false });
    signIn('technician', true);
    const { body: { id } } = await analyze({ message_photos: [await addTextedPhoto(customerId)] });
    expect((await call('GET', `/lawn/${id}`)).body.assessment.can_release).toBe(false);
    expect((await call('POST', `/lawn/${id}/send-report`, {})).status).toBe(404);
    expect(mockEmail).not.toHaveBeenCalled();
  });

  describe('Build lawn assessment on their own visit', () => {
    const gate = process.env.GATE_ASSESSMENT_ESTIMATE_PAGE;
    beforeEach(() => { process.env.GATE_ASSESSMENT_ESTIMATE_PAGE = 'true'; });
    afterAll(() => { if (gate === undefined) delete process.env.GATE_ASSESSMENT_ESTIMATE_PAGE; else process.env.GATE_ASSESSMENT_ESTIMATE_PAGE = gate; });
    async function visit(technicianId) {
      const customerId = await addCustomer({ onRoute: true });
      const [{ id }] = await mockPg('scheduled_services').insert({
        customer_id: customerId, technician_id: technicianId, scheduled_date: etDateString(), service_type: 'Waves Assessment', status: 'on_site',
      }).returning('id');
      await mockPg('scheduled_service_photo_staging').insert({ scheduled_service_id: id, technician_id: technicianId, photo_type: 'issue', s3_key: `service-photos/staged/${randomUUID()}.jpg`,
        image_sha256: randomUUID().replace(/-/g, '').repeat(2) });
      return id;
    }
    const build = (id, photo_ids, type = 'lawn') => call('POST', `/${type}`, { visit_photos: { scheduled_service_id: id, photo_ids } });

    test('reads the visit\'s photos, builds once with the office\'s analysis, and can open and send it', async () => {
      const id = await visit(techId);
      const cards = jest.spyOn(require('../services/lawn-cards'), 'cardsApply').mockReturnValue(true);
      const runCards = jest.spyOn(require('../services/lawn-cards'), 'runLawnCards').mockResolvedValue(null);
      const offer = await call('GET', `/visit/${id}/photos`);
      expect(offer).toMatchObject({ status: 200, body: { enabled: true, on_site: true, built: [], photos: [expect.any(Object)] } });
      const ids = offer.body.photos.map((photo) => photo.id);
      expect((await build(id, ids, 'pest')).status).toBe(403);
      await mockPg('scheduled_services').where({ id }).update({ status: 'confirmed' });
      expect((await build(id, ids)).status).toBe(409); // not before they arrive
      await mockPg('scheduled_services').where({ id }).update({ status: 'on_site' });
      expect(mockLadder).not.toHaveBeenCalled();

      const made = await build(id, ids);
      expect(made.status).toBe(201);
      expect(runCards).toHaveBeenCalledTimes(1);
      expect((await call('GET', `/visit/${id}/photos`)).body.built).toEqual([{ type: 'lawn', id: made.body.id }]);
      expect((await call('GET', `/lawn/${made.body.id}`)).body.assessment.can_release).toBe(true);
      expect((await build(id, ids)).status).toBe(409);
      expect(runCards).toHaveBeenCalledTimes(1);
      cards.mockRestore(); runCards.mockRestore();
    });

    test('a second tap while a build is running is refused unpaid, and so are photos from elsewhere', async () => {
      const id = await visit(techId);
      const cards = jest.spyOn(require('../services/lawn-cards'), 'cardsApply').mockReturnValue(true);
      const runCards = jest.spyOn(require('../services/lawn-cards'), 'runLawnCards').mockResolvedValue(null);
      const ids = (await call('GET', `/visit/${id}/photos`)).body.photos.map((photo) => photo.id);
      // The first tap, on a connection of its own: it holds the visit until its build is done.
      const { oneBuildAtATime } = require('../services/tech-photo-assessments');
      const mine = mockPg;
      const other = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
      try {
        let finish;
        let first;
        await new Promise((started) => {
          mockPg = other;
          first = oneBuildAtATime(id, () => new Promise((done) => { finish = done; started(); }));
        });
        mockPg = mine;
        expect((await build(id.toUpperCase(), ids)).status).toBe(409);
        expect(runCards).not.toHaveBeenCalled();
        finish('built');
        expect(await first).toBe('built');
      } finally { mockPg = mine; await other.destroy(); }
      const mixed = await call('POST', '/lawn', { visit_photos: { scheduled_service_id: id, photo_ids: ids }, message_photos: [{ message_id: randomUUID(), index: 0 }] });
      expect(mixed.status).toBe(400);
      expect(runCards).not.toHaveBeenCalled();
      expect((await build(id, ids)).status).toBe(201);
      expect(runCards).toHaveBeenCalledTimes(1);
      cards.mockRestore(); runCards.mockRestore();
    });

    test('a colleague\'s visit shows no photos and builds nothing', async () => {
      const [{ id: other }] = await mockPg('technicians').insert({ name: 'QA Colleague' }).returning('id');
      const id = await visit(other);
      signIn('admin');
      const ids = (await call('GET', `/visit/${id}/photos`)).body.photos.map((photo) => photo.id);
      signIn('technician', true);
      expect((await call('GET', `/visit/${id}/photos`)).status).toBe(404);
      expect((await build(id, ids)).status).toBe(404);
      expectNothingSpent();
    });
  });

  test('every other route stays with the office, even with office messages on', async () => {
    const customerId = await addCustomer({ onRoute: true });
    const { body: { id } } = await analyze({ message_photos: [await addTextedPhoto(customerId)] });
    signIn('technician', true);
    for (const [method, path] of [
      ['GET', '/'], ['GET', '/charts'], ['GET', `/customer/lawn/${id}`],
      ['POST', `/lawn/${id}/generate-link`], ['POST', `/lawn/${id}/edits`], ['POST', `/lawn/${id}/link`],
      ['POST', `/lawn/${id}/estimate`], ['DELETE', `/lawn/${id}/estimate/${randomUUID()}`],
    ]) {
      expect([method, path, (await call(method, path, method === 'POST' ? {} : undefined)).status]).toEqual([method, path, 403]);
    }
  });
});
