// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician opens, finishes and sends the
// estimates of customers on their route, whoever made them, and nobody else's (owner 2026-12-30).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res) => res.status(403).json({ error: 'Admin access required' }),
}));
const mockBell = { ringOfficeFirst: jest.fn(async () => ({ id: 'bell' })), ringSendFailed: jest.fn(async () => {}) };
// No text leaves this suite, also where the office's own sender runs.
const mockText = jest.fn(async () => ({ sent: true, providerMessageId: 'SM-synthetic' }));
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...args) => mockText(...args) }));
jest.mock('../services/tech-estimate-office-bell', () => Object.assign(mockBell, { ...jest.requireActual('../services/tech-estimate-office-bell'), ...mockBell }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(120000);

const GATES = ['GATE_WALKUP_TECH_ESTIMATE', 'GATE_TECH_ESTIMATE_DISCOUNTS', 'GATE_TECH_PRICE_CHANGES', 'GATE_ESTIMATE_PRICE_RAISE'];
const ADDRESS = '12 Sample Way, Bradenton, FL 34205';
const quote = (homeSqFt = 2000, selectedServices = ['PEST']) => ({
  engineRequest: { profile: { homeSqFt, lotSqFt: 8000, stories: 1, propertyType: 'Single Family' }, selectedServices, options: {} },
  inputs: { address: ADDRESS, homeSqFt: String(homeSqFt), svcPest: true },
});

postgres("a technician's clients' estimates against migrated PostgreSQL", () => {
  let database;
  let trx;
  let server;
  let base;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/e', require('../routes/tech-walkup-estimates'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/e`;
  });
  beforeEach(async () => {
    for (const gate of GATES) process.env[gate] = 'true';
    jest.clearAllMocks();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await technician();
  });
  afterEach(async () => { for (const gate of GATES) delete process.env[gate]; if (trx) await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await database?.destroy();
  });

  async function technician(fields = {}) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, can_create_estimates: true, ...fields }).returning('*'))[0];
  }
  async function client(tech, visit = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Route', last_name: 'Sample', phone: '+19415550142', email: 'route@example.invalid',
      address_line1: '12 Sample Way', city: 'Bradenton', state: 'FL', zip: '34205',
    });
    const [row] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: id, technician_id: tech.id, scheduled_date: etDateString(new Date()),
      service_type: 'Waves Assessment', status: 'confirmed', ...visit,
    }).returning('*');
    return { customerId: id, visit: row };
  }
  async function officeEstimate(customerId, fields = {}) {
    const id = randomUUID();
    return (await trx('estimates').insert({
      id, token: `fixture-${id}`, status: 'draft', customer_id: customerId, customer_name: 'Route Sample', customer_phone: '+19415550142',
      customer_email: 'route@example.invalid', address: ADDRESS, monthly_total: 59, pricing_authority: 'SERVER', estimate_data: JSON.stringify(quote()), ...fields,
    }).returning('*'))[0];
  }
  const walkup = (taker, customerId) => ({
    id: randomUUID(), technician_id: taker.id, customer_id: customerId, customer_was_created: true, had_existing_customer_match: false,
    submitted_first_name: 'Route', submitted_last_name: 'Sample', submitted_email: 'route@example.invalid', submitted_address: ADDRESS,
    consent_phone_normalized: '+19415550142', submitted_phone_raw: '9415550142', consent_at: new Date(), consent_text_version: 'v', consent_text: 't',
    expires_at: new Date(Date.now() + 86400000), idempotency_key: randomUUID(),
  });
  async function call(path, method = 'GET', body = undefined) {
    const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const stored = (id) => trx('estimates').where({ id }).first();
  const versionOf = async (id) => require('../services/admin-estimate-persistence').estimateEditVersion(await stored(id));
  const delivered = jest.fn(async () => ({ sent: true, channels: { sms: { ok: true } } }));
  async function send(scopeId, extra = {}, sender = delivered) {
    return require('../services/tech-walkup-estimates').sendWalkupEstimate({
      intakeId: scopeId, technician: mockStaff, isAdmin: false, channel: 'sms',
      body: { idempotencyKey: randomUUID(), shownPhone: '(941) 555-0142', shownEmail: 'route@example.invalid', ...extra }, sendEstimate: sender,
    });
  }

  test('opens, finishes and keeps an estimate the office made for a customer on their route', async () => {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId, { notes: 'Office: dog bites', bill_by_invoice: true });
    const scope = `/intakes/estimate-${est.id}`;

    const opened = await call(scope);
    expect(opened).toMatchObject({ status: 200, body: { estimateId: est.id, customerName: 'Route Sample', address: ADDRESS, maxSends: null } });
    expect(opened.body.readOnly).toBeUndefined();
    const source = await call(`${scope}/estimates/${est.id}/edit-source`);
    expect(source.body).toMatchObject({ editable: true, notes: '' });
    expect(JSON.stringify(source.body)).not.toContain('dog bites');

    const saved = await call(`${scope}/estimates/${est.id}`, 'PUT', { expectedEditVersion: source.body.editVersion, estimateData: quote(2600) });
    expect(saved).toMatchObject({ status: 200, body: { id: est.id, pricingAuthority: 'SERVER' } });
    // The customer, the office's note and how it bills are as the office left them.
    expect(await stored(est.id)).toMatchObject({ customer_id: customerId, address: ADDRESS, notes: 'Office: dog bites', bill_by_invoice: true });
  });

  test("another technician's customer is refused by id, by save, by visit and by send", async () => {
    const other = await technician();
    const { customerId, visit } = await client(other);
    const est = await officeEstimate(customerId);
    const scope = `/intakes/estimate-${est.id}`;
    const version = await versionOf(est.id);

    expect((await call('/mine')).body).toEqual([]);
    expect((await call(scope)).status).toBe(404);
    expect((await call(`${scope}/estimates/${est.id}/edit-source`)).status).toBe(404);
    expect((await call(`${scope}/calculate-estimate`, 'POST', quote().engineRequest)).status).toBe(404);
    expect((await call(`${scope}/estimates/${est.id}`, 'PUT', { estimateData: quote(2600) })).status).toBe(404);
    expect((await call(`/intakes/visit-${visit.id}`)).status).toBe(404);
    expect((await call(`/intakes/visit-${visit.id}/estimates`, 'POST', { estimateData: quote() })).status).toBe(404);
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: version })).rejects.toMatchObject({ status: 404 });
    expect(delivered).not.toHaveBeenCalled();
    expect(await versionOf(est.id)).toBe(version);
  });

  test('a customer whose last visit was over a week ago is off the route', async () => {
    const { customerId } = await client(mockStaff, { scheduled_date: etDateString(addETDays(new Date(), -9)), status: 'completed' });
    const est = await officeEstimate(customerId);
    expect((await call(`/intakes/estimate-${est.id}`)).status).toBe(404);
  });

  test('an estimate of theirs does not open another estimate in the same scope', async () => {
    const mine = await officeEstimate((await client(mockStaff)).customerId);
    const theirs = await officeEstimate((await client(await technician())).customerId);
    expect((await call(`/intakes/estimate-${mine.id}/estimates/${theirs.id}/edit-source`)).status).toBe(404);
    expect((await call(`/intakes/estimate-${mine.id}/estimates/${theirs.id}`, 'PUT', { estimateData: quote() })).status).toBe(404);
  });

  test('starts one estimate for their assessment visit, and that visit then shows it', async () => {
    const { customerId, visit } = await client(mockStaff);
    const scope = `/intakes/visit-${visit.id}`;
    expect((await call(scope)).body).toMatchObject({ estimateId: null, address: ADDRESS, phone: '+19415550142' });

    const created = await call(`${scope}/estimates`, 'POST', { estimateData: quote() });
    expect(created).toMatchObject({ status: 200, body: { status: 'draft', pricingAuthority: 'SERVER' } });
    // A second page that started before this save is told, never handed this estimate as its own.
    expect(await call(`${scope}/estimates`, 'POST', { estimateData: quote(3000) })).toMatchObject({ status: 409, body: { code: 'ESTIMATE_EXISTS' } });
    expect((await stored(created.body.id)).customer_id).toBe(customerId);

    const { assessmentEstimateSummary } = require('../services/assessment-estimate-summary');
    expect(await assessmentEstimateSummary(visit, { conn: trx })).toMatchObject({ state: 'found', estimate: { id: created.body.id } });
    expect((await call(scope)).body.estimateId).toBe(created.body.id);
    const source = await call(`${scope}/estimates/${created.body.id}/edit-source`);
    const saved = await call(`${scope}/estimates/${created.body.id}`, 'PUT', { expectedEditVersion: source.body.editVersion, estimateData: quote(2600) });
    expect(saved.status).toBe(200);
    // Editing keeps it on the visit.
    expect((await call(scope)).body.estimateId).toBe(created.body.id);
  });

  test("a colleague's visit to a shared customer starts nothing", async () => {
    const { customerId } = await client(mockStaff);
    const colleague = await technician();
    const [visit] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: colleague.id, scheduled_date: etDateString(new Date()),
      service_type: 'Waves Assessment', status: 'confirmed',
    }).returning('*');
    expect((await call(`/intakes/visit-${visit.id}`)).status).toBe(404);
    expect((await call(`/intakes/visit-${visit.id}/estimates`, 'POST', { estimateData: quote() })).status).toBe(404);
  });

  test('a visit that is not an assessment starts nothing', async () => {
    const { visit } = await client(mockStaff, { service_type: 'Quarterly Pest Control' });
    expect((await call(`/intakes/visit-${visit.id}`)).status).toBe(404);
  });

  test('sends the version they reviewed, once', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    const scopeId = `estimate-${est.id}`;
    await expect(send(scopeId, { expectedEditVersion: 'old' })).rejects.toMatchObject({ code: 'ESTIMATE_REVIEW_STALE' });
    await expect(send(scopeId)).rejects.toMatchObject({ code: 'ESTIMATE_REVIEW_STALE' });
    expect(delivered).not.toHaveBeenCalled();

    const reviewed = { expectedEditVersion: await versionOf(est.id), idempotencyKey: randomUUID() };
    expect(await send(scopeId, reviewed)).toMatchObject({ sent: true, maxSends: null });
    // The answer was lost and the phone asks again: the record answers, nothing goes twice.
    expect(await send(scopeId, reviewed)).toMatchObject({ sent: true, replayed: true });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0][2]).toMatchObject({ techEstimateSend: {} });
    expect(mockBell.ringSendFailed).not.toHaveBeenCalled();
  });

  test('a send that does not go rings the office', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    delivered.mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, error: 'blocked' } } });
    expect(await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).toMatchObject({ sent: false });
    expect(mockBell.ringSendFailed).toHaveBeenCalledWith(expect.objectContaining({ channels: { sms: { ok: false, error: 'blocked' } } }));
    expect(await stored(est.id)).toMatchObject({ status: 'send_failed', last_send_error: 'tech_send_not_sent' });
    // The office has it now, so a second try from the phone does not go.
    delivered.mockClear();
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'OFFICE_SENDS' });
    expect(delivered).not.toHaveBeenCalled();
  });

  test('a send that stopped with no answer goes to the office, and is not sent twice', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    delivered.mockImplementationOnce(async () => {
      const { estimate_data: data } = await stored(est.id);
      if (!data.manualSendAttempts?.length) throw new Error('fixture: no attempt was recorded');
      // The process died before the result was written.
      await trx('estimates').where({ id: est.id }).update({ status: 'draft', estimate_data: { ...data, manualSendAttempts: data.manualSendAttempts.map(({ result, ...entry }) => entry) } });
      throw Object.assign(new Error('lost'), { code: 'LOST' });
    });
    const first = await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) }).catch((err) => err);
    expect(mockBell.ringSendFailed.mock.calls.map(([bell]) => bell.channels)).toEqual([{ sms: { uncertain: true } }]);
    expect(first.sent).not.toBe(true);
    delivered.mockClear();
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'OFFICE_SENDS' });
    expect(delivered).not.toHaveBeenCalled();
  });

  test('a second tap while the first is still sending does not ring the office', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    const reviewed = { expectedEditVersion: await versionOf(est.id), idempotencyKey: randomUUID() };
    delivered.mockImplementationOnce(async () => {
      await send(`estimate-${est.id}`, reviewed).catch(() => {});
      return { sent: true, channels: { sms: { ok: true } } };
    });
    expect(await send(`estimate-${est.id}`, reviewed)).toMatchObject({ sent: true });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(mockBell.ringSendFailed).not.toHaveBeenCalled();
    expect((await stored(est.id)).last_send_error).toBeNull();
  });

  test('a send that went by text but may not have by email tells the office about that send', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    const wentAt = new Date();
    delivered.mockImplementationOnce(async () => {
      await trx('estimates').where({ id: est.id }).update({ status: 'sent', sent_at: wentAt });
      return { sent: true, channels: { sms: { ok: true }, email: { ok: false, uncertain: true } } };
    });
    await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) });
    expect(mockBell.ringSendFailed.mock.calls.map(([bell]) => bell.estimate.sent_at)).toEqual([wentAt]);
  });

  test('a revoked walk-up quote is not listed and does not open', async () => {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId);
    await trx('tech_walkup_intakes').insert({ ...walkup(mockStaff, customerId), estimate_id: est.id, revoked_at: new Date() });
    expect((await call('/mine')).body).toEqual([]);
    expect((await call(`/intakes/estimate-${est.id}`)).status).toBe(404);
  });

  test('a walk-up quote keeps its consent and send limit, whoever took it', async () => {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId);
    const taker = await technician();
    const intake = (fields) => trx('tech_walkup_intakes').where({ estimate_id: est.id }).update(fields);
    await trx('tech_walkup_intakes').insert({ ...walkup(taker, customerId), estimate_id: est.id, typed_by_tech: true, expires_at: new Date(Date.now() - 86400000) });
    const scopeId = `estimate-${est.id}`;
    expect((await call(`/intakes/${scopeId}`)).body).toMatchObject({ smsAllowed: false, maxSends: 3 });
    const expectedEditVersion = await versionOf(est.id);
    await expect(send(scopeId, { expectedEditVersion })).rejects.toMatchObject({ code: 'EMAIL_ONLY_TYPED_BY_TECH' });
    await intake({ typed_by_tech: false, send_count: 3 });
    await expect(send(scopeId, { expectedEditVersion })).rejects.toMatchObject({ code: 'SEND_CAP_REACHED' });
    expect(delivered).not.toHaveBeenCalled();
    await intake({ send_count: 0 });
    expect(await send(scopeId, { expectedEditVersion })).toMatchObject({ sent: true });
  });

  async function stopQuote() {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId);
    await trx('tech_walkup_intakes').insert({ ...walkup(mockStaff, customerId), estimate_id: est.id });
    return { est, reviewed: { expectedEditVersion: await versionOf(est.id), idempotencyKey: randomUUID() } };
  }
  const emailTries = async (est) => ((await stored(est.id)).estimate_data.manualSendAttempts || []).filter((attempt) => attempt.key.endsWith(':stop-email')).length;

  test('a text the real sender finds refused by STOP is tried by email', async () => {
    const { est, reviewed } = await stopQuote();
    const words = jest.spyOn(require('../routes/admin-sms-templates'), 'getTemplate').mockImplementation(async (_key, vars) => `Your estimate: ${vars.estimate_url}`);
    const mail = jest.spyOn(require('../services/sendgrid-mail'), 'isConfigured').mockReturnValue(false);
    mockText.mockResolvedValueOnce({ sent: false, blocked: true, code: 'SMS_OPTED_OUT', reason: 'STOP' });
    const answer = await send(`estimate-${est.id}`, reviewed, null);
    expect(answer).toMatchObject({ stoppedSms: true });
    expect(await emailTries(est)).toBe(1);
    words.mockRestore();
    mail.mockRestore();
  });

  test('a second tap after the office changed the price starts no email of the new one', async () => {
    const { est, reviewed } = await stopQuote();
    delivered.mockResolvedValueOnce({ sent: false, channels: { sms: { ok: false, code: 'SMS_OPTED_OUT', error: 'STOP' } } });
    await send(`estimate-${est.id}`, reviewed);
    expect(await emailTries(est)).toBe(1);
    // The phone lost the answer before the email was tried, and the office then changed the price.
    const { estimate_data: data } = await stored(est.id);
    data.manualSendAttempts = data.manualSendAttempts.filter((attempt) => !attempt.key.endsWith(':stop-email'));
    await trx('estimates').where({ id: est.id }).update({ monthly_total: 99, status: 'draft', estimate_data: data });
    delivered.mockClear();
    expect(await send(`estimate-${est.id}`, reviewed)).toMatchObject({ sent: false, stoppedSms: true, replayed: true, fallbackEmailed: false });
    expect(delivered).not.toHaveBeenCalled();
    expect(await emailTries(est)).toBe(0);
  });

  test("a note to the customer never replaces the office's hidden note, or shows it", async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { notes: 'Office: dog bites' });
    const path = `/intakes/estimate-${est.id}/estimates/${est.id}`;
    const save = async (notes) => {
      const data = quote(2600);
      Object.assign(data.inputs, { notes, clientNoteShown: true });
      return call(path, 'PUT', { expectedEditVersion: await versionOf(est.id), notes, estimateData: data });
    };
    expect(await save('Gate is on the left')).toMatchObject({ status: 409, body: { code: 'OFFICE_NOTE' } });
    expect((await save('')).status).toBe(200);
    const row = await stored(est.id);
    expect(row.notes).toBe('Office: dog bites');
    expect(row.estimate_data.inputs.clientNoteShown).toBe(false);
    expect(require('../services/estimate-client-note').publicNotes(row.notes, row.estimate_data)).toEqual({ notes: null });
  });

  test("a long note the customer sees is not cut by a technician's save", async () => {
    const notes = `Gate on the left. ${'Long note. '.repeat(150)}End`;
    const data = quote();
    Object.assign(data.inputs, { notes, clientNoteShown: true });
    const est = await officeEstimate((await client(mockStaff)).customerId, { notes, estimate_data: JSON.stringify(data) });
    const next = quote(2600);
    Object.assign(next.inputs, { notes, clientNoteShown: true });
    const saved = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), notes, estimateData: next });
    expect(saved.status).toBe(200);
    const row = await stored(est.id);
    expect([row.notes, row.estimate_data.inputs.notes]).toEqual([notes, notes]);

    const changed = `Gate on the right. ${notes.slice(18)}`;
    Object.assign(next.inputs, { notes: changed });
    const refused = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), notes: changed, estimateData: next });
    expect(refused).toMatchObject({ status: 409, body: { code: 'OFFICE_NOTE' } });
    expect((await stored(est.id)).notes).toBe(notes);
  });

  test("a long hidden office note does not stop a technician's save", async () => {
    const notes = `Office: ${'dog bites. '.repeat(150)}`.trim();
    const est = await officeEstimate((await client(mockStaff)).customerId, { notes });
    const saved = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), notes: '', estimateData: quote(2600) });
    expect(saved.status).toBe(200);
    expect((await stored(est.id)).notes).toBe(notes);
  });

  test("a visit linked to the customer's other home is priced for that home", async () => {
    const { customerId, visit } = await client(mockStaff);
    const [home] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '99 Other Street', city: 'Venice', state: 'FL', zip: '34285', is_primary: false, active: true }).returning('*');
    await trx('scheduled_services').where({ id: visit.id }).update({ property_id: home.id, service_address_line1: null });
    expect((await call(`/intakes/visit-${visit.id}`)).body.address).toBe('99 Other Street, Venice, FL 34285');
  });

  test('a first save stops when the office moved the visit to another home', async () => {
    const { customerId, visit } = await client(mockStaff);
    await trx('customers').where({ id: customerId }).update({ address_line1: '99 Other Street' });
    expect(await call(`/intakes/visit-${visit.id}/estimates`, 'POST', { estimateData: quote() })).toMatchObject({ status: 409, body: { code: 'ADDRESS_CHANGED' } });
    expect(await trx('estimates').where({ customer_id: customerId })).toEqual([]);
  });

  test('an older price is saved once before it goes, and one the customer has goes as it is', async () => {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId, { pricing_authority: null });
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'ESTIMATE_PRICE_OLD' });
    const saved = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), estimateData: quote() });
    expect(saved.status).toBe(200);
    expect(await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).toMatchObject({ sent: true });
    const old = await officeEstimate(customerId, { pricing_authority: null, status: 'sent', sent_at: new Date() });
    expect(await send(`estimate-${old.id}`, { expectedEditVersion: await versionOf(old.id) })).toMatchObject({ sent: true });
  });

  test('a save made from an older copy is refused', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    const path = `/intakes/estimate-${est.id}/estimates/${est.id}`;
    const old = await versionOf(est.id);
    await trx('estimates').where({ id: est.id }).update({ monthly_total: 75 });
    for (const expectedEditVersion of [old, undefined]) {
      expect(await call(path, 'PUT', { expectedEditVersion, estimateData: quote() })).toMatchObject({ status: 409, body: { code: 'ESTIMATE_REVIEW_STALE' } });
    }
  });

  test('an expired draft of the visit is not opened again, and one they made stays on their list off the route', async () => {
    const { customerId, visit } = await client(mockStaff);
    const scope = `/intakes/visit-${visit.id}`;
    const first = (await call(`${scope}/estimates`, 'POST', { estimateData: quote() })).body.id;
    await trx('estimates').where({ id: first }).update({ expires_at: new Date(Date.now() - 86400000) });
    expect((await call(scope)).body.estimateId).toBeNull();
    const second = await call(`${scope}/estimates`, 'POST', { estimateData: quote() });
    expect(second.status).toBe(200);
    expect(second.body.id).not.toBe(first);

    await trx('scheduled_services').where({ customer_id: customerId }).update({ scheduled_date: etDateString(addETDays(new Date(), -9)), status: 'completed' });
    const listed = (await call('/mine')).body;
    expect(listed.map((row) => row.id).sort()).toEqual([first, second.body.id].sort());
    expect(listed.every((row) => row.token === null && row.editIntakeId === null)).toBe(true);
  });

  test('offers only the ways the estimate itself can be sent, and says when an earlier try is unknown', async () => {
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId, { customer_email: null });
    expect((await call(`/intakes/estimate-${est.id}`)).body).toMatchObject({ smsAllowed: true, emailAllowed: false });

    const key = randomUUID();
    const expectedEditVersion = await versionOf(est.id);
    delivered.mockRejectedValueOnce(new Error('connection lost'));
    await send(`estimate-${est.id}`, { expectedEditVersion, idempotencyKey: key }).catch(() => {});
    const data = (await stored(est.id)).estimate_data;
    data.manualSendAttempts = [{ ...(data.manualSendAttempts || [])[0], key, startedAt: new Date().toISOString(), binding: JSON.stringify(['sms', null, expectedEditVersion, null, null]) }];
    delete data.manualSendAttempts[0].result;
    await trx('estimates').where({ id: est.id }).update({ status: 'draft', estimate_data: JSON.stringify(data) });
    await expect(send(`estimate-${est.id}`, { expectedEditVersion, idempotencyKey: key })).rejects.toMatchObject({ status: 409, code: 'SEND_OUTCOME_UNCERTAIN' });
  });

  test.each(['tech_send_uncertain', 'tech_send_not_sent'])('a text the office took over (%s) is not sent again from the phone', async (code) => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { status: 'send_failed', last_send_error: code });
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'OFFICE_SENDS' });
    expect(delivered).not.toHaveBeenCalled();
  });

  // ── The office's limits are off (owner 2026-12-30): any estimate of a customer on their route goes from their own tap ──

  test.each([
    ['a one-time total over $1,000', { onetime_total: 4800 }],
    ['a termite quote', { estimate_data: JSON.stringify({ ...quote(2000, ['TRENCHING']), inputs: { svcTrenching: true } }) }],
    ['a commercial quote', { category: 'COMMERCIAL', estimate_data: JSON.stringify({ ...quote(), isCommercial: true, commercialRiskType: 'office_low', inputs: { commercialRiskType: 'office_low' } }) }],
    ['one the customer already has', { status: 'viewed', sent_at: new Date(), onetime_total: 4800 }],
  ])('%s goes from the technician', async (_label, fields) => {
    const est = await officeEstimate((await client(mockStaff)).customerId, fields);
    expect(await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).toMatchObject({ sent: true });
    expect(mockBell.ringOfficeFirst).not.toHaveBeenCalled();
  });

  test('an AI draft goes once the technician says they checked it, and never shows them why it was flagged', async () => {
    const data = { ...quote(), estimatorEngine: { lane: 'yellow', laneReasons: ['caller sounded unsure'] } };
    const est = await officeEstimate((await client(mockStaff)).customerId, { estimate_data: JSON.stringify(data) });
    const expectedEditVersion = await versionOf(est.id);
    const refused = await send(`estimate-${est.id}`, { expectedEditVersion }).catch((err) => err);
    expect(refused).toMatchObject({ status: 409, code: 'ENGINE_REVIEW_REQUIRED' });
    expect(refused.message).toMatch(/came from a call or the website/);
    expect(refused.message).not.toMatch(/unsure|Draft Review/);
    expect(delivered).not.toHaveBeenCalled();
    expect(await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id), acknowledgeEngineReview: true })).toMatchObject({ sent: true });
  });

  const guessedLawn = () => ({ estimate_data: JSON.stringify({ ...quote(), engineResult: { lineItems: [{ service: 'lawn_care', turfBasis: 'lotFallback' }] } }) });
  const yellow = () => ({ estimate_data: JSON.stringify({ ...quote(), estimatorEngine: { lane: 'yellow', laneReasons: ['caller sounded unsure'], evidence: ['said two acres'] } }) });

  test.each([
    ['guessed lawn', guessedLawn()],
    ['low-confidence price', { estimate_data: JSON.stringify({ ...quote(), engineResult: { lineItems: [{ service: 'pest_control', pricingConfidence: 'low' }] } }) }],
  ])('a %s goes once the technician says they checked it', async (_label, fields) => {
    const est = await officeEstimate((await client(mockStaff)).customerId, fields);
    const expectedEditVersion = await versionOf(est.id);
    await expect(send(`estimate-${est.id}`, { expectedEditVersion })).rejects.toMatchObject({ status: 409, code: 'ENGINE_REVIEW_REQUIRED' });
    expect(delivered).not.toHaveBeenCalled();
    expect(await send(`estimate-${est.id}`, { expectedEditVersion, acknowledgeEngineReview: true })).toMatchObject({ sent: true });
  });

  test("a technician's save keeps an AI draft flagged, with what the office reviews it by, until they check it at the send", async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, yellow());
    const saved = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), estimateData: { ...quote(2200), estimatorEngine: { lane: 'green' } } });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.body)).not.toMatch(/unsure|two acres/);
    expect((await stored(est.id)).estimate_data.estimatorEngine).toMatchObject({ lane: 'yellow', laneReasons: ['caller sounded unsure'], evidence: ['said two acres'] });
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'ENGINE_REVIEW_REQUIRED' });
  });

  test.each([['guessed lawn', guessedLawn()], ['AI draft', yellow()]])('a %s on another home of the group is checked before any of them goes', async (_label, fields) => {
    const { est } = await twoHomes(null, fields);
    const { group } = (await call(`/intakes/estimate-${est.id}`)).body;
    const body = { expectedEditVersion: await versionOf(est.id), groupVersions: group.versions };
    await expect(send(`estimate-${est.id}`, body)).rejects.toMatchObject({ status: 409, code: 'ENGINE_REVIEW_REQUIRED' });
    expect(delivered).not.toHaveBeenCalled();
    expect(await send(`estimate-${est.id}`, { ...body, acknowledgeEngineReview: true })).toMatchObject({ sent: true });
    expect(delivered.mock.calls[0][2]).toMatchObject({ homesReviewed: true, reviewedGroupVersions: group.versions });
  });

  test("a home with a price the server never worked out keeps the group from going, here and under the sender's lock", async () => {
    const { est, other } = await twoHomes(null, { pricing_authority: 'CLIENT_FALLBACK' });
    const body = async () => ({ expectedEditVersion: await versionOf(est.id), groupVersions: (await call(`/intakes/estimate-${est.id}`)).body.group.versions });
    const refused = await send(`estimate-${est.id}`, await body()).catch((err) => err);
    expect(refused).toMatchObject({ status: 409, code: 'ESTIMATE_PRICE_OLD' });
    expect(refused.message).toMatch(/99 Other Street/);
    await trx('estimates').whereIn('id', [est.id, other.id]).update({ updated_at: new Date() });
    const { executeEstimateSend } = require('../routes/admin-estimates');
    const late = await executeEstimateSend({ database: trx, estimateId: est.id, technicianId: mockStaff.id, body: { ...(await body()), sendMethod: 'sms', idempotencyKey: randomUUID() }, extraSendOptions: { techEstimateSend: {}, serverPricesOnly: true } });
    expect(late.status).toBe(409);
    expect(mockText).not.toHaveBeenCalled();
  });

  test("another home's palms are counted on its own estimate, and the technician is told which", async () => {
    const palms = { lineItems: [{ service: 'tree_shrub', palmCountFromLookup: true, palmCount: 6 }] };
    const { est } = await twoHomes(null, { estimate_data: JSON.stringify({ ...quote(), engineResult: palms }) });
    const { group } = (await call(`/intakes/estimate-${est.id}`)).body;
    const refused = await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id), groupVersions: group.versions, confirmedPalmCount: 6 }).catch((err) => err);
    expect(refused).toMatchObject({ status: 409, code: 'GROUP_HOME_PALMS' });
    expect(refused.message).toMatch(/99 Other Street/);
    expect(delivered).not.toHaveBeenCalled();
  });

  test('a flagged price on an estimate the customer has is saved only once the technician says they checked it', async () => {
    const fields = { status: 'viewed', sent_at: new Date(), expires_at: new Date(Date.now() + 5 * 86400000) };
    const est = await officeEstimate((await client(mockStaff)).customerId, fields);
    const lawn = quote(2000, ['PEST', 'LAWN']);
    lawn.inputs.svcLawn = true;
    const before = await stored(est.id);
    for (const extra of [{ dryRun: true }, {}]) {
      const refused = await save(est, lawn, extra);
      expect(refused).toMatchObject({ status: 409, body: { code: 'ENGINE_REVIEW_REQUIRED' } });
      expect(refused.body.error).toMatch(/already has this estimate/);
    }
    expect((await stored(est.id)).estimate_data).toEqual(before.estimate_data);
    expect((await save(est, lawn, { acknowledgeEngineReview: true })).status).toBe(200);
    const draft = await officeEstimate((await client(mockStaff)).customerId);
    expect((await save(draft, lawn)).status).toBe(200);
  });

  test("a grouped estimate previews with only its own home's services, as its save prices it", async () => {
    const { est } = await twoHomes();
    const evidence = jest.spyOn(require('../services/waveguard-existing-services'), 'resolveCustomerQualifyingEvidence');
    const grouped = () => evidence.mock.calls.map(([, asked]) => asked.groupedEstimate);
    expect((await call(`/intakes/estimate-${est.id}/calculate-estimate`, 'POST', quote().engineRequest)).status).toBe(200);
    expect(grouped()).toEqual([true]);
    evidence.mockRestore();
  });

  const unsettledStations = () => ({ estimate_data: JSON.stringify({ ...quote(), engineResult: { lineItems: [{ service: 'termite_bait', price: 300, pricingKnobs: { baitLength: { source: 'county_walls', feet: 300, reviewReasons: ['termite_bait_county_photo_disagree'] } } }] } }) });
  test.each([['an AI draft', yellow()], ['an unsettled termite station count', unsettledStations()]])("the office's own group sender lets another home with %s go only on that check", async (_label, fields) => {
    const { est, other } = await twoHomes(null, fields);
    // This suite's own connection reads times to the millisecond, and the sender's claim compares them.
    await trx('estimates').whereIn('id', [est.id, other.id]).update({ updated_at: new Date() });
    const words = jest.spyOn(require('../routes/admin-sms-templates'), 'getTemplate').mockImplementation(async (_key, vars) => `Your estimate: ${vars.estimate_url}`);
    const { executeEstimateSend } = require('../routes/admin-estimates');
    const { group } = (await call(`/intakes/estimate-${est.id}`)).body;
    const body = { sendMethod: 'sms', expectedEditVersion: await versionOf(est.id), groupVersions: group.versions, acknowledgeEngineReview: true };
    const office = await executeEstimateSend({ database: trx, estimateId: est.id, technicianId: mockStaff.id, body: { ...body, idempotencyKey: randomUUID() } });
    expect(office.status).toBeGreaterThanOrEqual(400);
    expect(mockText).not.toHaveBeenCalled();
    const went = await send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id), groupVersions: (await call(`/intakes/estimate-${est.id}`)).body.group.versions, acknowledgeEngineReview: true }, null);
    expect(went).toMatchObject({ sent: true, channels: { sms: { ok: true } } });
    expect(mockText).toHaveBeenCalledTimes(1);
    expect((await stored(other.id)).status).toBe('sent');
    words.mockRestore();
  });

  test('a sent estimate can be changed into a termite or a commercial one, and saves the price it previewed', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { status: 'sent', sent_at: new Date(), expires_at: new Date(Date.now() + 5 * 86400000) });
    const termite = quote(2000, ['PEST', 'TERMITE_BAIT']);
    termite.inputs.svcTermiteBait = true;
    const commercial = quote(4000);
    Object.assign(commercial.engineRequest.profile, { propertyType: 'Commercial', isCommercial: true, commercialRiskType: 'office_low', commercialSubtype: 'office', commercialPestCadence: 'monthly' });
    for (const data of [termite, commercial]) {
      const preview = await call(`/intakes/estimate-${est.id}/calculate-estimate`, 'POST', data.engineRequest);
      expect(preview.status).toBe(200);
      const saved = await call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), estimateData: data });
      expect(saved).toMatchObject({ status: 200, body: { pricingAuthority: 'SERVER' } });
      expect(saved.body.monthlyTotal).toBeCloseTo(preview.body.recurring.grandTotal, 2);
    }
    expect((await stored(est.id)).estimate_data.engineRequest.profile.commercialPestCadence).toBe('monthly');
  });

  async function twoHomes(secondCustomerId, secondFields = {}) {
    const { customerId } = await client(mockStaff);
    const estimate_group_id = randomUUID();
    const est = await officeEstimate(customerId, { estimate_group_id });
    const other = await officeEstimate(secondCustomerId || customerId, { estimate_group_id, address: '99 Other Street, Venice, FL 34285', ...secondFields });
    return { est, other };
  }

  test('several homes go together, after the technician saw each home and its price', async () => {
    const { est, other } = await twoHomes();
    const scopeId = `estimate-${est.id}`;
    const { group } = (await call(`/intakes/${scopeId}`)).body;
    expect(group.homes).toHaveLength(2);
    expect(group.homes).toEqual(expect.arrayContaining([expect.objectContaining({ id: other.id, address: '99 Other Street', status: 'draft', createdAt: expect.any(String), monthlyTotal: 59 })]));
    const expectedEditVersion = await versionOf(est.id);
    await expect(send(scopeId, { expectedEditVersion })).rejects.toMatchObject({ code: 'ESTIMATE_REVIEW_STALE' });
    await trx('estimates').where({ id: other.id }).update({ monthly_total: 99 });
    await expect(send(scopeId, { expectedEditVersion, groupVersions: group.versions })).rejects.toMatchObject({ status: 409 });
    expect(delivered).not.toHaveBeenCalled();
    const now = (await call(`/intakes/${scopeId}`)).body.group.versions;
    expect(await send(scopeId, { expectedEditVersion, groupVersions: now })).toMatchObject({ sent: true });
  });

  test("a group with a home of a colleague's customer shows none of it and does not go", async () => {
    const { est } = await twoHomes((await client(await technician())).customerId);
    const opened = await call(`/intakes/estimate-${est.id}`);
    expect(opened.status).toBe(200);
    expect(JSON.stringify(opened.body)).not.toMatch(/99 Other/);
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id), groupVersions: {} })).rejects.toMatchObject({ code: 'GROUP_OFF_ROUTE' });
    expect(delivered).not.toHaveBeenCalled();
  });

  test('a home whose earlier text may have gone keeps the whole group with the office', async () => {
    const { est } = await twoHomes(null, { last_send_error: 'tech_send_uncertain' });
    const { group } = (await call(`/intakes/estimate-${est.id}`)).body;
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id), groupVersions: group.versions })).rejects.toMatchObject({ code: 'OFFICE_SENDS' });
    expect(delivered).not.toHaveBeenCalled();
  });

  // ── Prices and discounts: a reason and one notice each time ──

  const notices = () => trx('notifications').whereRaw("metadata ->> 'dedupeKey' LIKE 'tech-price-change:%'").orderBy('created_at');
  const detailOf = (notice) => notice.detail || notice.metadata.detail;
  const save = async (est, estimateData, extra = {}) => call(`/intakes/estimate-${est.id}/estimates/${est.id}`, 'PUT', { expectedEditVersion: await versionOf(est.id), estimateData, ...extra });
  const withOptions = (options, inputs = {}) => { const data = quote(); Object.assign(data.engineRequest.options, options); Object.assign(data.inputs, inputs); return data; };
  const raise = (raiseAmount, reason) => withOptions({ linePriceOverrides: { pest_control: { raiseAmount, reason } } });
  const typed = (value, internalReason, type = 'PERCENT') => withOptions({ manualDiscount: { source: 'legacy_custom', type, value, label: 'Neighbor', internalReason } });
  // An estimate priced by the server, as a real one is.
  async function priced(estimateData = quote()) {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    expect((await save(est, estimateData)).status).toBe(200);
    await trx('notifications').whereRaw("metadata ->> 'dedupeKey' LIKE 'tech-price-change:%'").del();
    return stored(est.id);
  }

  test('a raise needs a reason, raises the price, and tells the owner once with both prices, the reason and who', async () => {
    const est = await priced();
    expect(await save(est, raise(10, ''))).toMatchObject({ status: 400 });
    expect(Number((await stored(est.id)).monthly_total)).toBe(Number(est.monthly_total));

    // The dry run the page makes first tells nobody.
    expect((await save(est, raise(10, 'Two dogs in the yard'), { dryRun: true })).status).toBe(200);
    expect(await notices()).toHaveLength(0);
    expect((await save(est, raise(10, 'Two dogs in the yard'))).status).toBe(200);
    const after = await stored(est.id);
    expect(Number(after.monthly_total)).toBeGreaterThan(Number(est.monthly_total));
    const [notice, ...more] = await notices();
    expect(notice.metadata.severity).toBe('needs-you');
    expect(more).toEqual([]);
    expect(notice.title).toMatch(/Synthetic's price change for Route Sample/);
    expect(detailOf(notice)).toMatch(/Pest control \$[\d.]+ to \$[\d.]+ a visit\. Reason: Two dogs in the yard/);
    expect(detailOf(notice)).toMatch(new RegExp(`now \\$${Number(after.monthly_total).toFixed(2)} a month.*It was \\$${Number(est.monthly_total).toFixed(2)} a month`));
    // Saving it again unchanged is not a price change.
    expect((await save(est, raise(10, 'Already on this estimate'))).status).toBe(200);
    expect(await notices()).toHaveLength(1);
    expect((await stored(est.id)).estimate_data.engineRequest.options.linePriceOverrides.pest_control.reason).toBe('Two dogs in the yard');
  });

  test('a typed price never lowers a line', async () => {
    const est = await priced();
    for (const entry of [{ raiseAmount: -10, reason: 'x' }, { price: 1, reason: 'x' }]) {
      const refused = await save(est, withOptions({ linePriceOverrides: { pest_control: entry } }));
      expect(refused.status).toBe(400);
    }
    expect(await versionOf(est.id)).toBe(require('../services/admin-estimate-persistence').estimateEditVersion(est));
  });

  test('a typed discount lowers the price with a reason, and taking it off needs one too', async () => {
    const est = await priced();
    expect(await save(est, typed(10, ''))).toMatchObject({ status: 400, body: { code: 'PRICE_REASON_REQUIRED' } });
    expect((await save(est, typed(10, 'Lives next door to a client'))).status).toBe(200);
    expect(Number((await stored(est.id)).monthly_total)).toBeLessThan(Number(est.monthly_total));
    expect(detailOf((await notices())[0])).toMatch(/No discount to 10% off\. Reason: Lives next door/);

    const removed = await save(est, quote());
    expect(removed).toMatchObject({ status: 409, body: { code: 'PRICE_CHANGE_REASON_REQUIRED' } });
    expect((await stored(est.id)).estimate_data.engineRequest.options.manualDiscount.value).toBe(10);
    expect((await save(est, quote(), { priceChangeReason: 'Not a neighbor after all' })).status).toBe(200);
    expect(Number((await stored(est.id)).monthly_total)).toBe(Number(est.monthly_total));
    expect(await notices()).toHaveLength(2);
  });

  test('a discount from the list takes its amount from the list, whatever the page says', async () => {
    const est = await priced();
    const row = await trx('discounts').where({ discount_key: 'military' }).first();
    const preset = (value) => withOptions({ manualDiscount: { source: 'catalog_preset', presetKey: 'military', type: 'PERCENT', value, label: 'Military', internalReason: 'Showed ID' } });
    expect((await save(est, preset(Number(row.amount)))).status).toBe(200);
    expect((await stored(est.id)).estimate_data.engineRequest.options.manualDiscount).toMatchObject({ presetKey: 'military', value: Number(row.amount), internalReason: 'Showed ID' });
    // Another amount under that name is a typed discount: kept as one, and told as one.
    expect((await save(est, preset(40))).status).toBe(200);
    expect((await stored(est.id)).estimate_data.engineRequest.options.manualDiscount.presetKey).toBeUndefined();
    expect((await notices())).toHaveLength(2);
  });

  test("an estimate the office priced by hand opens for editing, keeps the office's price, and hides why", async () => {
    const data = typed(15, 'neighbor of the owner');
    data.firstVisitDiscount = { amount: 25, label: '$25 off', internalReason: 'owner promised it' };
    const { customerId } = await client(mockStaff);
    const est = await officeEstimate(customerId, { estimate_data: JSON.stringify(data) });
    const scope = `/intakes/estimate-${est.id}`;
    const opened = await call(scope);
    expect(opened.body.readOnly).toBeUndefined();
    const source = (await call(`${scope}/estimates/${est.id}/edit-source`)).body;
    expect(source).toMatchObject({ editable: true, operatorFirstVisitDiscount: { amount: 25, internalReason: 'Already on this estimate' } });
    expect(JSON.stringify([opened.body, source])).not.toMatch(/neighbor of|owner promised/);

    // The page sends back what it was given, with another home size.
    const next = structuredClone({ engineRequest: source.engineRequest, inputs: source.inputs, firstVisitDiscount: source.operatorFirstVisitDiscount });
    next.engineRequest.profile.homeSqFt = 2600;
    const preview = await call(`${scope}/calculate-estimate`, 'POST', { ...next.engineRequest, operatorFirstVisitDiscount: next.firstVisitDiscount });
    expect(preview.status).toBe(200);
    expect(JSON.stringify(preview.body)).not.toMatch(/neighbor of|owner promised/);
    expect((await save(est, next)).status).toBe(200);
    const row = await stored(est.id);
    expect(row.estimate_data.engineRequest.options.manualDiscount).toMatchObject({ value: 15, internalReason: 'neighbor of the owner' });
    expect(row.estimate_data.firstVisitDiscount).toMatchObject({ amount: 25, internalReason: 'owner promised it' });
    expect(await notices()).toEqual([]);
    // What the page showed is what was saved.
    expect(Number(row.monthly_total)).toBeCloseTo(Number(preview.body.recurring?.grandTotal ?? preview.body.estimate?.recurring?.grandTotal), 2);
  });

  test("the office's other price knobs stay as saved, whatever a technician's page sends", async () => {
    const data = quote(2000, ['PEST', 'PALM_INJECTION']);
    data.engineRequest.options.palmInjection = { palmCount: 4, treatmentType: 'nutrition', customPricePerPalm: 80 };
    data.inputs.tierExtensionPick = { offered: ['mosquito', 'lawn_care'], unticked: ['lawn_care'] };
    const { settleTerms, withTerms, memberPick } = require('../services/tech-price-terms');
    const posted = structuredClone(data);
    posted.engineRequest.options.palmInjection.customPricePerPalm = 5;
    posted.engineRequest.options.initialRoachPriceOverride = 1;
    posted.engineRequest.profile.commercialPestCadence = 'monthly';
    const clean = withTerms(posted, data, await settleTerms({ database: trx, posted, saved: data }));
    expect(clean.engineRequest.options.palmInjection).toMatchObject({ palmCount: 4, customPricePerPalm: 80 });
    expect(clean.engineRequest.options.initialRoachPriceOverride).toBeUndefined();
    expect(clean.engineRequest.profile.commercialPestCadence).toBe('monthly');
    expect(memberPick(data)).toEqual({ tierExtensionKeys: ['mosquito'], tierExtensionKeptKeys: ['lawn_care'] });
  });

  test("the office's free termite setup and matched yearly price stay, whatever a technician's page sends", async () => {
    const est = await priced();
    const terms = { waiveSetup: true, otherYearlyPrice: 199 };
    const row = await stored(est.id);
    await trx('estimates').where({ id: est.id }).update({ estimate_data: JSON.stringify({ ...row.estimate_data, operatorTermiteTerms: terms }) });
    for (const posted of [{ operatorTermiteTerms: { waiveSetup: true, otherYearlyPrice: 1 } }, {}]) {
      expect((await save(est, { ...quote(), ...posted })).status).toBe(200);
      expect((await stored(est.id)).estimate_data.operatorTermiteTerms).toMatchObject(terms);
    }
  });

  test("the preview prices a matched termite year on the floors the office saved, as the save does", async () => {
    const termite = quote(2000, ['TERMITE_BAIT']);
    Object.assign(termite.engineRequest.options, { termiteBaitSystem: 'trelona', termitePlan: 'annual_monitoring' });
    const est = await priced(termite);
    const row = await stored(est.id);
    const priceAt = async (floor) => {
      const operatorTermiteTerms = { waiveSetup: true, otherYearlyPrice: 1, yearlyFloors: { withPest: floor, alone: floor } };
      await trx('estimates').where({ id: est.id }).update({ estimate_data: JSON.stringify({ ...row.estimate_data, operatorTermiteTerms }) });
      const preview = await call(`/intakes/estimate-${est.id}/calculate-estimate`, 'POST', termite.engineRequest);
      expect(preview.status).toBe(200);
      expect((await save(est, termite)).status).toBe(200);
      const monthly = Number((await stored(est.id)).monthly_total);
      expect(preview.body.recurring.grandTotal ?? preview.body.recurring.monthlyTotal).toBeCloseTo(monthly, 2);
      return monthly;
    };
    expect(await priceAt(120)).toBeCloseTo(10, 2);
    expect(await priceAt(180)).toBeCloseTo(15, 2);
  });

  test.each([['with its form', quote().inputs], ['with no form', undefined]])('an estimate %s reopens with the discount and raise it holds, and never says why', async (_label, inputs) => {
    const est = await officeEstimate((await client(mockStaff)).customerId);
    const data = { ...typed(10, 'owes us a favor'), inputs };
    data.engineRequest.options.linePriceOverrides = [{ service: 'pest_control', raiseAmount: 7, reason: 'difficult customer' }];
    await trx('estimates').where({ id: est.id }).update({ estimate_data: JSON.stringify(data) });
    const { body } = await call(`/intakes/estimate-${est.id}/estimates/${est.id}/edit-source`);
    expect(inputs ? body.inputs : body.draftPriceFields).toMatchObject({
      manualDiscountPreset: '__custom__', manualDiscountType: 'PERCENT', manualDiscountValue: '10', linePriceOverrides: { pest_control: { raiseAmount: 7 } },
    });
    expect(JSON.stringify(body)).not.toMatch(/favor|difficult/);
  });

  const withCallback = () => quote(2000, ['PEST', 'OT_PEST']);
  const setStored = async (est, change) => {
    const { estimate_data: data } = await stored(est.id);
    change(data);
    await trx('estimates').where({ id: est.id }).update({ estimate_data: JSON.stringify(data) });
  };
  const oneTime = async (est) => Number((await stored(est.id)).onetime_total);

  const sized = (services) => { const data = quote(2000, services); Object.assign(data.engineRequest.profile, { measuredTurfSf: 4000, estimatedTurfSf: 4000 }); return data; };
  // What the page posts when the technician opens an estimate and saves it as it is.
  async function asOpened(est, services) {
    const { body } = await call(`/intakes/estimate-${est.id}/estimates/${est.id}/edit-source`);
    const form = body.inputs || body.draftPriceFields;
    const data = sized(services);
    Object.assign(data.inputs, form);
    if (Object.keys(form.linePriceOverrides).length) data.engineRequest.options.linePriceOverrides = form.linePriceOverrides;
    if (Number(form.manualDiscountValue) > 0) data.engineRequest.options.manualDiscount = { source: 'legacy_custom', type: form.manualDiscountType, value: Number(form.manualDiscountValue), label: form.manualDiscountLabel, internalReason: form.manualDiscountInternalReason };
    if (form.waiveWaveGuardSetupFee) data.operatorPriceAdjustment = { waiveSetupFee: true, internalReason: form.waiveWaveGuardSetupFeeReason };
    if (Number(form.firstVisitDiscountAmount) > 0) data.firstVisitDiscount = { amount: Number(form.firstVisitDiscountAmount), label: form.firstVisitDiscountLabel, internalReason: form.firstVisitDiscountReason };
    return data;
  }
  const office = { type: 'PERCENT', label: 'Office deal', internalReason: 'office reason' };
  const HELD = {
    'a discount': [['PEST'], (data) => { data.engineRequest.options.manualDiscount = { ...office, source: 'legacy_custom', value: 10 }; }],
    'a retired discount from the list': [['PEST'], (data) => { data.engineRequest.options.manualDiscount = { ...office, source: 'catalog_preset', presetKey: 'gone_2025', value: 15 }; }],
    'a lawn discount the office let go under the floor': [['LAWN'], (data) => { data.engineRequest.options.manualDiscount = { ...office, source: 'legacy_custom', value: 60, floorBreachAcknowledged: true }; }],
    'a free service': [['PEST', 'OT_PEST'], (data) => { data.engineRequest.options.serviceSpecificDiscounts = [{ service: 'one_time_pest', discountType: 'free_service', label: 'Free visit' }]; }],
    'a service the list gives free': [['PEST', 'OT_PEST'], (data) => { data.engineRequest.options.serviceSpecificDiscounts = [{ service: 'one_time_pest', presetKey: 'free_visit', discountType: 'free_service', label: 'Free visit' }]; }],
    'a credit for part of a service': [['PEST', 'OT_PEST'], (data) => { data.engineRequest.options.serviceSpecificDiscounts = [{ service: 'one_time_pest', requestedAmount: 40, label: '$40 credit' }]; }],
    'a raise': [['PEST'], (data) => { data.engineRequest.options.linePriceOverrides = { pest_control: { raiseAmount: 12, reason: 'office reason' } }; }],
    'a set price': [['PEST', 'OT_PEST'], (data) => { data.engineRequest.options.linePriceOverrides = { one_time_pest: 50 }; }],
    'a waived setup fee': [['PEST'], (data) => { data.operatorPriceAdjustment = { waiveSetupFee: true, internalReason: 'office reason' }; }],
    'money off the first visit': [['PEST'], (data) => { data.firstVisitDiscount = { amount: 25, label: 'First visit', internalReason: 'office reason' }; }],
  };
  const totals = async (est) => { const row = await stored(est.id); return [row.monthly_total, row.annual_total, row.onetime_total].map(Number); };
  const discountsOnly = ['a discount', 'a retired discount from the list', 'a lawn discount the office let go under the floor', 'a free service', 'a service the list gives free', 'a credit for part of a service'];

  test.each([
    ...Object.keys(HELD).map((name) => [name, 'the request', () => {}]),
    ...discountsOnly.map((name) => [name, 'the priced result alone', (data) => { delete data.engineRequest.options.manualDiscount; delete data.engineRequest.options.serviceSpecificDiscounts; data.inputs = quote().inputs; }]),
    ...discountsOnly.map((name) => [name, 'an AI draft with no form', (data) => { delete data.engineRequest; delete data.inputs; }]),
  ])('%s held in %s: the technician opens it, saves it as it is, and the price does not move', async (name, _where, strip) => {
    const [services, hold] = HELD[name];
    const est = await priced(sized(services));
    const plain = await totals(est);
    // The office's own save, so the prices on file are real ones.
    await setStored(est, hold);
    const { estimate_data: held } = await stored(est.id);
    const { saveWalkupEstimate } = require('../services/tech-walkup-estimates');
    await saveWalkupEstimate({ database: trx, intakeId: `estimate-${est.id}`, estimateId: est.id, technician: { ...mockStaff, role: 'admin' }, isAdmin: true,
      body: { expectedEditVersion: await versionOf(est.id), estimateData: { engineRequest: held.engineRequest, inputs: held.inputs, operatorPriceAdjustment: held.operatorPriceAdjustment, firstVisitDiscount: held.firstVisitDiscount } } });
    const before = await totals(est);
    if (name !== 'money off the first visit') expect(before).not.toEqual(plain);
    await setStored(est, strip);
    const saved = await save(est, await asOpened(est, services));
    expect([saved.status, saved.body.error]).toEqual([200, undefined]);
    expect(await totals(est)).toEqual(before);
    expect(await notices()).toEqual([]);
  });

  test('only a service the list gives free stays free when it costs more; a credit never grows past its dollars', () => {
    const { termsOf, withTerms } = require('../services/tech-price-terms');
    const replayed = (credit) => {
      const saved = { engineResult: { lineItems: [{ service: 'one_time_pest', price: 100, priceAfterDiscount: 0, serviceSpecificDiscountApplied: true }], summary: { serviceSpecificDiscounts: [{ service: 'one_time_pest', discountType: 'free_service', capped: true, ...credit }] } } };
      return withTerms(quote(2000, ['OT_PEST']), saved, termsOf(saved)).engineRequest.options.serviceSpecificDiscounts[0].requestedAmount;
    };
    expect(replayed({ presetKey: 'free_visit', requestedAmount: 100, amount: 100 })).toBeUndefined();
    expect(replayed({ presetKey: 'credit_120', requestedAmount: 120, amount: 100 })).toBe(120);
    expect(replayed({ presetKey: 'credit_100', discountType: 'fixed_amount', requestedAmount: 100, amount: 100 })).toBe(100);
    expect(replayed({ requestedAmount: 100, amount: 100 })).toBe(100);
    expect(replayed({ presetKey: 'old', amount: 40, discountType: 'fixed_amount' })).toBe(40);
  });

  test('the notice reads each price from its own estimate when the home changes size too', async () => {
    const est = await priced(raise(10, 'Big yard'));
    const visit = async () => (await stored(est.id)).estimate_data.engineResult.lineItems.find((line) => line.service === 'pest_control').perApp;
    const from = await visit();
    expect((await save(est, quote(4200), { priceChangeReason: 'Measured again' })).status).toBe(200);
    const to = await visit();
    expect(to).not.toBeCloseTo(from - 10, 2);
    expect(detailOf((await notices())[0])).toContain(`Pest control $${from.toFixed(2)} to $${to.toFixed(2)} a visit. Reason: Measured again`);
  });

  test.each([50, '50'])('an older set price (%p) under ours stays, and taking it off needs a reason and tells the owner', async (held) => {
    const est = await priced(withCallback());
    const full = await oneTime(est);
    await setStored(est, (data) => { data.engineRequest.options.linePriceOverrides = { one_time_pest: held }; });
    const opened = await call(`/intakes/estimate-${est.id}/estimates/${est.id}/edit-source`);
    expect(opened.body.inputs.linePriceOverrides).toMatchObject({ one_time_pest: { price: held } });
    const echo = withCallback();
    echo.engineRequest.options.linePriceOverrides = { one_time_pest: { price: String(held), reason: 'Already on this estimate' } };
    expect((await save(est, echo)).status).toBe(200);
    expect(await oneTime(est)).toBe(50 + 99); // with the setup fee
    expect(await notices()).toEqual([]);
    expect(await save(est, withCallback())).toMatchObject({ status: 409, body: { code: 'PRICE_CHANGE_REASON_REQUIRED' } });
    expect(await oneTime(est)).toBe(50 + 99); // with the setup fee
    expect((await save(est, withCallback(), { priceChangeReason: 'Old deal ended' })).status).toBe(200);
    expect(await oneTime(est)).toBe(full);
    expect(detailOf((await notices())[0])).toMatch(/\$50\.00 to \$\d+.*Old deal ended/);
  });

  test('with the two switches off, a price stays as the office saved it', async () => {
    const est = await priced(typed(10, 'office gave it'));
    delete process.env.GATE_TECH_ESTIMATE_DISCOUNTS;
    delete process.env.GATE_TECH_PRICE_CHANGES;
    expect((await call(`/intakes/estimate-${est.id}`)).body).toMatchObject({ canRaisePrices: false, canDiscount: false });
    const both = raise(10, 'why');
    both.engineRequest.options.manualDiscount = typed(50, 'why').engineRequest.options.manualDiscount;
    expect((await save(est, both)).status).toBe(200);
    const row = await stored(est.id);
    expect(row.estimate_data.engineRequest.options.manualDiscount.value).toBe(10);
    expect(row.estimate_data.engineRequest.options.linePriceOverrides).toBeUndefined();
    expect(Number(row.monthly_total)).toBe(Number(est.monthly_total));
    expect(await notices()).toEqual([]);
  });

  test('the price change and its notice are saved together or not at all', async () => {
    const est = await priced();
    const down = jest.spyOn(require('../services/admin-alert-compose'), 'raiseAdminAlert').mockRejectedValueOnce(new Error('bell down'));
    expect((await save(est, raise(10, 'Big yard'))).status).toBe(500);
    down.mockRestore();
    expect(Number((await stored(est.id)).monthly_total)).toBe(Number(est.monthly_total));
  });

  test("a colleague's customer: no price, no discount, no notice", async () => {
    const est = await officeEstimate((await client(await technician())).customerId);
    expect((await save(est, raise(10, 'mine now'))).status).toBe(404);
    expect((await call(`/intakes/estimate-${est.id}/calculate-estimate`, 'POST', raise(10, 'mine now').engineRequest)).status).toBe(404);
    expect(await notices()).toEqual([]);
  });

  test('an archived customer is off the list', async () => {
    const { customerId } = await client(mockStaff);
    await officeEstimate(customerId);
    await trx('customers').where({ id: customerId }).update({ deleted_at: new Date() });
    expect((await call('/mine')).body).toEqual([]);
  });

  test("a customer's own checkout in progress is not a quote to open", async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { source: 'one_tap_purchase' });
    expect((await call('/mine')).body).toEqual([]);
    expect((await call(`/intakes/estimate-${est.id}`)).status).toBe(404);
  });

  test('one that ran out is not sent, before the nightly job marks it', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { status: 'sent', expires_at: new Date(Date.now() - 60000) });
    expect((await call(`/intakes/estimate-${est.id}`)).body.readOnly.canSend).toBe(false);
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: await versionOf(est.id) })).rejects.toMatchObject({ code: 'ESTIMATE_NOT_SENDABLE' });
  });

  test('goes only to the phone on the screen', async () => {
    const { customerId, visit } = await client(mockStaff);
    await trx('customers').where({ id: customerId }).update({ phone: '+19415550199' });
    const { id } = (await call(`/intakes/visit-${visit.id}/estimates`, 'POST', { estimateData: quote() })).body;
    const expectedEditVersion = await versionOf(id);
    await expect(send(`visit-${visit.id}`, { expectedEditVersion })).rejects.toMatchObject({ code: 'ESTIMATE_REVIEW_STALE' });
    expect(delivered).not.toHaveBeenCalled();
    expect(await send(`visit-${visit.id}`, { expectedEditVersion, shownPhone: '+19415550199' })).toMatchObject({ sent: true });
  });

  test('no cost or margin reaches a technician, in a new price or a saved one', async () => {
    const { visit } = await client(mockStaff);
    const scope = `/intakes/visit-${visit.id}`;
    const data = quote(2000, ['PEST', 'LAWN', 'MOSQUITO', 'TREE_SHRUB', 'TERMITE_BAIT']);
    Object.assign(data.engineRequest.profile, { estimatedTurfSf: 4000, estimatedBedAreaSf: 900 });
    const priced = await call(`${scope}/calculate-estimate`, 'POST', data.engineRequest);
    const { id } = (await call(`${scope}/estimates`, 'POST', { estimateData: data })).body;
    const source = await call(`${scope}/estimates/${id}/edit-source`);
    expect([priced.status, source.body.editable]).toEqual([200, true]);
    const found = [];
    const look = (value) => Object.entries(value || {}).forEach(([key, item]) => {
      if (/cost|margin|labor|burden|overhead|wage|profit/i.test(key) && typeof item === 'number') found.push(key);
      if (item && typeof item === 'object') look(item);
    });
    look(priced.body);
    look(source.body);
    expect(found).toEqual([]);
    expect(source.body.result.results.lawnMeta).toBeTruthy();
  });

  test('an accepted estimate can be looked at, not edited or sent', async () => {
    const est = await officeEstimate((await client(mockStaff)).customerId, { status: 'accepted', accepted_at: new Date(), price_locked_at: new Date() });
    const opened = await call(`/intakes/estimate-${est.id}`);
    expect(opened.body.readOnly).toMatchObject({ canSend: false, status: 'accepted' });
    await expect(send(`estimate-${est.id}`, { expectedEditVersion: opened.body.readOnly.editVersion })).rejects.toMatchObject({ code: 'ESTIMATE_NOT_SENDABLE' });
  });
});
