// The assessment report text's two database rules, through PostgreSQL: who is never texted as a stranger, and the
// one-minute send claim. The shared sender is a stub (assessment-report-text.test.js runs the real one); the template
// render, the opt-out lookup and the claim are real. Synthetic rows only, each test in a transaction that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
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
const mockSend = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: (...args) => mockSend(...args),
}));

const knex = require('knex');
const { randomUUID } = require('crypto');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(90000);
let database;
let mockPg;

const NUMBER = '+19415550142';
const ASSESSMENT_ID = randomUUID();
const SENT = { sent: true, providerMessageId: `SM${'a1'.repeat(16)}`, deliveryOutcome: 'accepted' };
const NOT_SENT = { sent: false, blocked: true, code: 'INVALID_NUMBER', reason: 'Not a mobile number.', deliveryOutcome: 'not_sent' };
const OPTED_OUT = { ok: false, blocked: true, code: 'SMS_OPTED_OUT', error: 'This number has opted out of texts.' };
const JUST_SENT = { ok: false, uncertain: true, code: 'JUST_SENT', error: 'A text of this report to this number was started in the last minute. Check the conversation before sending it again.' };

// A customer who holds `phone` exactly as stored; smsEnabled leaves no preferences row when omitted.
async function addCustomer(phone, smsEnabled) {
  const id = randomUUID();
  await mockPg('customers').insert({
    id, first_name: 'Pat', last_name: 'Synthetic', phone, email: `qa-${id.slice(0, 8)}@example.test`, active: true,
    address_line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205',
  });
  if (smsEnabled !== undefined) {
    await mockPg('notification_prefs').insert({ customer_id: id, sms_enabled: smsEnabled }).onConflict('customer_id').merge({ sms_enabled: smsEnabled });
  }
  return id;
}
const send = (over = {}) => require('../services/assessment-report-text').sendAssessmentReportText({
  type: 'lawn', assessmentId: ASSESSMENT_ID, to: NUMBER, firstName: 'Pat', reportUrl: `https://portal.wavespestcontrol.com/lawn-report/${'a'.repeat(32)}`,
  recipientType: null, recipientId: null, capturedAt: '2026-12-01T15:00:00.000Z', ...over,
});
const claims = () => mockPg('sms_send_claims').where('claim_key', 'like', 'assessment_report_text:%');
// The minute passes for every claim held now.
const passTheMinute = () => claims().update({ created_at: mockPg.raw("NOW() - interval '61 seconds'") });

describeDb('the assessment report text (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
  });
  beforeEach(async () => {
    mockPg = await database.transaction();
    mockSend.mockReset().mockResolvedValue(SENT);
  });
  afterEach(async () => {
    const trx = mockPg;
    mockPg = database;
    await trx.rollback();
  });
  afterAll(async () => { if (database) await database.destroy(); });

  describe('a number with no customer link is looked up in every stored format', () => {
    test.each(['(941) 555-0142', '941-555-0142', '941.555.0142', '9415550142', '19415550142', '+1 941 555 0142', NUMBER])(
      'a customer with texts off who holds the number as %s is not texted, and no claim is taken',
      async (stored) => {
        const id = await addCustomer(stored, false);
        // Stored as typed: the shared sender's exact match on +1 E.164 does not find the formatted rows.
        expect((await mockPg('customers').where({ id }).first('phone')).phone).toBe(stored);
        expect(await send()).toEqual(OPTED_OUT);
        expect(await send({ recipientType: 'lead', recipientId: randomUUID() })).toEqual(OPTED_OUT);
        expect(mockSend).not.toHaveBeenCalled();
        expect(await claims()).toEqual([]);
      },
    );

    test('texts on, no preferences row, or texts off on another number: the text goes to the shared sender', async () => {
      await addCustomer('(941) 555-0142', true);
      await addCustomer('941-555-0142');
      await addCustomer('(941) 555-0143', false);
      expect(await send()).toEqual({ ok: true });
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    test('one holder with texts off is enough, whoever else shares the number', async () => {
      await addCustomer('(941) 555-0142', true);
      await addCustomer('941-555-0142', false);
      expect(await send()).toEqual(OPTED_OUT);
    });

    test('a customer-linked text answers through that customer alone (the shared sender reads their own row)', async () => {
      await addCustomer('(941) 555-0142', false);
      const linked = await addCustomer(NUMBER, true);
      expect(await send({ recipientType: 'customer', recipientId: linked })).toEqual({ ok: true });
      expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({ customerId: linked, audience: 'customer' }));
    });
  });

  describe('one assessment is texted to one number at most once a minute', () => {
    test('a second send inside the minute stops before the sender, and one after the minute goes', async () => {
      expect(await send()).toEqual({ ok: true });
      expect(await send()).toEqual(JUST_SENT);
      expect(mockSend).toHaveBeenCalledTimes(1);

      await passTheMinute();
      expect(await send()).toEqual({ ok: true });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(await claims()).toHaveLength(1);
    });

    test('another number, another assessment and the other report type each have their own minute', async () => {
      expect(await send()).toEqual({ ok: true });
      expect(await send({ to: '+19415550143' })).toEqual({ ok: true });
      expect(await send({ assessmentId: randomUUID() })).toEqual({ ok: true });
      expect(await send({ type: 'pest' })).toEqual({ ok: true });
      expect(await claims()).toHaveLength(4);
    });

    test('a text that did not go gives its claim back, so the next send goes at once', async () => {
      mockSend.mockResolvedValueOnce(NOT_SENT);
      expect(await send()).toMatchObject({ ok: false, code: 'INVALID_NUMBER' });
      expect(await claims()).toEqual([]);
      expect(await send()).toEqual({ ok: true });
    });

    test('a text the provider may have taken keeps its claim', async () => {
      mockSend.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await send()).toMatchObject({ ok: false, uncertain: true });
      expect(await send()).toEqual(JUST_SENT);
    });

    // The first send hangs past its minute, a second send takes the claim and goes, and only then does the first fail.
    test('a send that fails slowly does not free the claim a later send took', async () => {
      mockSend.mockImplementationOnce(async () => {
        await passTheMinute();
        expect(await send()).toEqual({ ok: true });
        return NOT_SENT;
      });
      expect(await send()).toMatchObject({ ok: false, code: 'INVALID_NUMBER' });
      expect(mockSend).toHaveBeenCalledTimes(2);

      // The second send's claim stands: a third send inside its minute is refused.
      expect(await claims()).toHaveLength(1);
      expect(await send()).toEqual(JUST_SENT);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  });
});
