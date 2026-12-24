const SKIP = !process.env.DATABASE_URL;
// Second-contact requests on the real migrated schema (services/customer-contact-requests.js). Every test runs inside one
// outer transaction that is rolled back. The approval runs the real PUT /admin/customers/:id handler. Names are synthetic.
const { randomUUID } = require('crypto');

let mockDb;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockDb(...args),
  get: (_t, prop) => mockDb[prop],
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// Any customer text or email would go through one of these.
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/sendgrid-mail', () => ({ sendOne: jest.fn(), sendBatch: jest.fn(), isConfigured: () => true }));

const { etDateString } = require('../utils/datetime-et');
const migration = require('../models/migrations/20261222120000_customer_contact_requests');
const Requests = require('../services/customer-contact-requests');
const { withoutIds } = require('./helpers/without-ids');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('second-contact requests on PostgreSQL', () => {
  let database;
  let trx;
  let techId;
  let otherTechId;
  let adminId;
  let customerId;
  let visitId;

  const requester = (role, id) => ({ techRole: role, technicianId: id, ip: '127.0.0.1', get: () => 'jest' });
  const tech = () => requester('technician', techId);
  const admin = () => requester('admin', adminId);
  const person = (over = {}) => ({ customerId, name: 'Robin Sample', phone: '(941) 555-0142', email: 'robin@example.com', relationship: 'spouse_partner', ...over });
  const ask = (over, req = tech()) => Requests.askForContact(trx, req, visitId, person(over));
  const customer = () => trx('customers').where({ id: customerId }).first();
  const requestRow = () => trx('customer_contact_requests').where({ customer_id: customerId }).orderBy('created_at', 'desc').first();
  const bell = (id) => trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`contact-request:${id}`]).first();
  const refused = (work) => work.then(() => { throw new Error('expected a refusal'); }, (err) => {
    if (!err.refusal && !err.status) throw err;
    return err.refusal || { status: err.status, body: { code: err.code } };
  });
  const approve = async (id, { includeEmail = false } = {}) => {
    const { version } = await Requests.previewApproval(trx, id, { includeEmail });
    return Requests.approveRequest(trx, admin(), id, { version, includeEmail });
  };

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await database.transaction();
    mockDb = trx;
    await migration.up(trx);
    [techId, otherTechId, adminId] = (await trx('technicians').insert([{ name: 'Ada Example' }, { name: 'Ben Example' }, { name: 'Office Example' }]).returning('id')).map((r) => r.id);
    [{ id: customerId }] = await trx('customers').insert({
      first_name: 'Pat', last_name: 'Sample', phone: '+19415550100', email: 'pat@example.com', address_line1: '10 Sample St', city: 'Bradenton', state: 'FL', zip: '34205',
    }).returning('id');
    [{ id: visitId }] = await trx('scheduled_services').insert({
      customer_id: customerId, technician_id: techId, scheduled_date: etDateString(), service_type: 'Quarterly Pest Control', status: 'confirmed',
    }).returning('id');
  });
  afterEach(async () => {
    // Roll back first: a failed check below must not leave the transaction open and block the next test.
    await trx.rollback();
    expect(require('../services/messaging/send-customer-message').sendCustomerMessage).not.toHaveBeenCalled();
    expect(require('../services/twilio').sendSMS).not.toHaveBeenCalled();
    expect(require('../services/sendgrid-mail').sendOne).not.toHaveBeenCalled();
  });

  test('an ask rings one admin bell and writes no contact slot', async () => {
    const seen = await ask();
    expect(seen).toMatchObject({ canAsk: false, canDecide: false, contacts: [], request: { name: 'Robin Sample', mine: true, phone: '+19415550142' } });
    expect(await customer()).toMatchObject({ service_contact_name: null, service_contact_phone: null, service_contact_email: null });
    const row = await requestRow();
    expect(row).toMatchObject({ status: 'open', requested_by: techId, scheduled_service_id: visitId });
    const alert = await bell(row.id);
    expect(alert.recipient_type).toBe('admin');
    // The bell names the customer only.
    expect(withoutIds(alert)).not.toMatch(/Robin|0142|robin@/);
    const audits = await trx('audit_log').where({ resource_id: customerId });
    expect(withoutIds(audits)).not.toMatch(/Robin|0142|robin@/);
  });

  test("another technician sees who was asked for, never the phone or email, and cannot take it back", async () => {
    await ask();
    await trx('customers').where({ id: customerId }).update({ service_contact_name: 'Lee Sample', service_contact_phone: '+19415550177', service_contact_role: 'tenant' });
    await trx('scheduled_services').where({ id: visitId }).update({ technician_id: otherTechId });
    const other = requester('technician', otherTechId);
    const seen = await Requests.readVisitContacts(trx, other, visitId);
    expect(seen.contacts).toEqual([{ name: 'Lee Sample', relationship: 'tenant' }]);
    expect(seen.request).toEqual({ id: expect.any(String), name: 'Robin Sample', relationship: 'spouse_partner', mine: false });
    expect(await refused(Requests.withdrawRequest(trx, other, visitId, { requestId: seen.request.id }))).toMatchObject({ status: 409 });
    expect(await refused(Requests.readVisitContacts(trx, tech(), visitId))).toMatchObject({ status: 403 });
  });

  test('only a live visit of their own, one open ask, and plain refusals that name nobody', async () => {
    expect(await refused(ask({ phone: '' }))).toMatchObject({ status: 400 });
    expect(await refused(ask({ phone: '12' }))).toMatchObject({ status: 400 });
    expect(await refused(ask({ relationship: 'neighbor' }))).toMatchObject({ status: 400 });
    expect(await refused(ask({ phone: '941-555-0100' }))).toMatchObject({ status: 400, body: { error: 'That phone or email is already on this account.' } });
    expect(await refused(ask({ customerId: randomUUID() }))).toMatchObject({ status: 409 });
    expect(await refused(ask({}, requester('technician', otherTechId)))).toMatchObject({ status: 403 });
    await ask();
    expect(await refused(ask({ phone: '941-555-0143' }))).toMatchObject({ status: 409, body: { code: 'request_open' } });
    await Requests.withdrawRequest(trx, tech(), visitId, { requestId: (await requestRow()).id });
    await trx('scheduled_services').where({ id: visitId }).update({ status: 'completed' });
    expect(await refused(ask())).toMatchObject({ status: 403 });
  });

  test('approving saves the contact and closes the ask and its bell; the email only when ticked', async () => {
    await ask();
    const { id } = await requestRow();
    const plain = await Requests.previewApproval(trx, id);
    expect(plain.effects.join(' ')).toMatch(/does not give the new contact app sign-in/);
    expect(plain.effects.join(' ')).not.toContain('robin@example.com');
    expect((await Requests.previewApproval(trx, id, { includeEmail: true })).effects.join(' ')).toContain('robin@example.com');
    expect(await approve(id)).toEqual({ approved: true, customerId });
    expect(await customer()).toMatchObject({ service_contact_name: 'Robin Sample', service_contact_phone: '+19415550142', service_contact_role: 'spouse_partner' });
    expect((await customer()).service_contact_email || null).toBeNull();
    expect(await requestRow()).toMatchObject({ status: 'approved', decided_by: adminId });
    expect((await bell(id)).metadata.autoCleared).toBeTruthy();
    // A second tap finds it handled and adds nobody twice.
    expect(await refused(Requests.previewApproval(trx, id))).toMatchObject({ status: 409, body: { code: 'request_closed' } });
    expect((await customer()).service_contact2_name || null).toBeNull();
  });

  test('the check says a seller or an agent gets no appointment emails', async () => {
    await ask({ relationship: 'home_seller' });
    const shown = (await Requests.previewApproval(trx, (await requestRow()).id, { includeEmail: true })).effects.join(' ');
    expect(shown).toMatch(/robin@example\.com gets no appointment emails/);
    expect(shown).not.toMatch(/can get this account's appointment emails/);
  });

  test('taking back something that is not a request is refused plainly', async () => {
    for (const requestId of [undefined, 'nope', { id: 1 }]) {
      expect(await refused(Requests.withdrawRequest(trx, tech(), visitId, { requestId }))).toMatchObject({ status: 400 });
    }
  });

  test('approving with the email ticked saves it', async () => {
    await ask();
    await approve((await requestRow()).id, { includeEmail: true });
    expect((await customer()).service_contact_email).toBe('robin@example.com');
  });

  describe('the preview says who on file loses what', () => {
    const GATES = ['GATE_CONTACT_LOGIN', 'GATE_CONTACT_LOGIN_HOLDER_ONLY', 'GATE_CONTACT_FULL_ACCESS', 'DISABLE_CONTACT_CONSENT_GATE'];
    const was = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
    const setGates = (values) => GATES.forEach((name) => { if (values[name] === undefined) delete process.env[name]; else process.env[name] = values[name]; });
    afterEach(() => setGates(was));
    const effects = async (gates, fields = {}) => {
      setGates(gates);
      await trx('customers').where({ id: customerId }).update({
        service_contact_name: 'Lee Sample', service_contact_phone: '+19415550177', service_contacts_consent_at: new Date(), ...fields,
      });
      if (!(await requestRow())) await ask();
      return (await Requests.previewApproval(trx, (await requestRow()).id)).effects.join(' ');
    };

    test('texts and sign-in, both only when the contact has them now', async () => {
      expect(await effects({ GATE_CONTACT_LOGIN: 'true' })).toContain('Lee Sample will stop getting texts and lose app sign-in until');
      expect(await effects({})).toContain('Lee Sample will stop getting texts until');
      expect(await effects({ GATE_CONTACT_LOGIN: 'true', DISABLE_CONTACT_CONSENT_GATE: '1' })).toContain('Lee Sample will lose app sign-in until');
      expect(await effects({ GATE_CONTACT_LOGIN: 'true' }, { service_contacts_consent_at: null })).not.toContain('Lee Sample will');
    });

    test('an approval is refused when who loses what changed after the check', async () => {
      await effects({ GATE_CONTACT_LOGIN: 'true' });
      const { id } = await requestRow();
      const { version } = await Requests.previewApproval(trx, id);
      await trx('customers').where({ id: customerId }).update({ service_preferences: JSON.stringify({ unconsented_slot_phone_keys: ['9415550177'] }) });
      expect(await refused(Requests.approveRequest(trx, admin(), id, { version }))).toMatchObject({ status: 409, body: { code: 'preview_changed' } });
      expect((await requestRow()).status).toBe('open');
    });

    test('a contact the office verified keeps sign-in, and one held out of texts loses none', async () => {
      const gates = { GATE_CONTACT_LOGIN: 'true', GATE_CONTACT_FULL_ACCESS: 'true' };
      const verified = { service_preferences: JSON.stringify({ admin_verified_login_phone_keys: ['9415550177'] }) };
      expect(await effects(gates, verified)).toContain('Lee Sample will stop getting texts until');
      const held = { service_preferences: JSON.stringify({ unconsented_slot_phone_keys: ['9415550177'] }) };
      expect(await effects(gates, held)).not.toContain('Lee Sample will');
    });
  });

  test('a contact list that changed after the preview: nothing is saved and the ask stays open', async () => {
    await ask();
    const { id } = await requestRow();
    const { version } = await Requests.previewApproval(trx, id);
    await trx('customers').where({ id: customerId }).update({ service_contact_name: 'Lee Sample', service_contact_phone: '+19415550177' });
    expect(await refused(Requests.approveRequest(trx, admin(), id, { version }))).toMatchObject({ status: 409, body: { code: 'preview_changed' } });
    expect(await refused(Requests.approveRequest(trx, admin(), id, {}))).toMatchObject({ status: 409 });
    expect((await requestRow()).status).toBe('open');
    expect((await customer()).service_contact2_name || null).toBeNull();
  });

  test('rejecting and taking back save nothing, clear the phone and email, and close the bell', async () => {
    await ask();
    const first = await requestRow();
    await Requests.rejectRequest(trx, admin(), first.id);
    expect(await trx('customer_contact_requests').where({ id: first.id }).first()).toMatchObject({ status: 'rejected', phone: null, email: null });
    expect((await bell(first.id)).metadata.autoCleared).toBeTruthy();
    const again = await ask();
    const seen = await Requests.withdrawRequest(trx, tech(), visitId, { requestId: again.request.id });
    expect(seen).toMatchObject({ request: null, canAsk: true });
    expect((await customer()).service_contact_name || null).toBeNull();
  });

  test('a request cannot be taken back once the visit is someone else\'s, even when that lands during the tap', async () => {
    await ask();
    const { id } = await requestRow();
    const Scope = require('../services/technician-visit-scope');
    const lockVisit = Scope.lockOwnedLiveVisit;
    const lock = jest.spyOn(Scope, 'lockOwnedLiveVisit').mockImplementation(async (conn, ...rest) => {
      await conn('scheduled_services').where({ id: visitId }).update({ technician_id: otherTechId });
      return lockVisit(conn, ...rest);
    });
    try {
      expect(await refused(Requests.withdrawRequest(trx, tech(), visitId, { requestId: id }))).toMatchObject({ status: 403 });
    } finally { lock.mockRestore(); }
    expect(await requestRow()).toMatchObject({ status: 'open', phone: '+19415550142' });
  });

  test('a merged or archived customer: the ask is closed with its bell, and one on an archived customer cannot be approved', async () => {
    await ask();
    const { id } = await requestRow();
    const { version } = await Requests.previewApproval(trx, id);
    await trx('customers').where({ id: customerId }).update({ deleted_at: new Date() });
    expect(await refused(Requests.approveRequest(trx, admin(), id, { version }))).toMatchObject({ status: 409 });
    await Requests.supersedeForCustomer(trx, customerId, 'archived');
    expect(await requestRow()).toMatchObject({ status: 'superseded', phone: null });
    expect((await bell(id)).metadata.autoCleared).toBeTruthy();
  });
});
