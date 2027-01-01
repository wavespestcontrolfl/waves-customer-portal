// A roach, flea or bed bug visit booked from a phone call gets the prep guide the Schedule sends (owner 2027-01-01).
// Runs the real tagger against the migrated PostgreSQL database in a transaction that is rolled back (skips without
// DATABASE_URL; CI runs it). Only the text sender is a stub.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(60000);
process.env.GATE_TREATMENT_AUTOMATION_ENROLL = 'true'; // read once, when the switches load

let mockTrx;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockTrx(...args);
  proxy.raw = (...args) => mockTrx.raw(...args);
  proxy.transaction = (...args) => mockTrx.transaction(...args);
  ['fn', 'schema'].forEach((key) => Object.defineProperty(proxy, key, { get: () => mockTrx[key] }));
  return proxy;
});
jest.mock('../middleware/admin-auth', () => new Proxy({}, { get: () => (_req, _res, next) => next() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: jest.fn(async () => ({ sent: true })) }));

const { randomUUID } = require('crypto');
const knexLib = require('knex');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { buildTriageItem } = require('../services/call-routing-gates');
const { runOutboundReviewConfirmHook } = require('../services/outbound-review-confirm');
const { armLinkedVisitComms } = require('../services/booking/new-caller-visit');
const processor = require('../services/call-recording-processor');
const { sendPrepForCallPass, sendPrepForOfficeConfirm, sendCallBookingPrep, sendPrepForStaffAccept } = require('../services/call-booking-prep');

const PHONE = '+19415550142';
const EMAIL = 'caller-prep-test@example.com';
const OTHER_PHONE = '+19415550143';
const owns = async () => true;

(SKIP ? describe.skip : describe)('prep for a visit booked from a phone call', () => {
  let knex; let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await knex.transaction();
    mockTrx = trx;
    await trx('automation_templates').whereIn('key', ['cockroach', 'flea', 'bed_bug']).update({ enabled: true });
  });
  afterEach(() => trx.rollback());

  async function book({ email = null, serviceType = 'Cockroach Treatment Service', ...visit } = {}) {
    const [customer] = await trx('customers').insert({
      first_name: 'Test', last_name: 'Caller', email, phone: PHONE, address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211', active: true,
    }).returning('*');
    const [row] = await trx('scheduled_services').insert({
      customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), 7)), service_type: serviceType, status: 'confirmed', ...visit,
    }).returning('*');
    return row;
  }
  const emails = (visit) => trx('automation_enrollments').where({ customer_id: visit.customer_id }).pluck('template_key');
  const texts = () => sendCustomerMessage.mock.calls.map(([m]) => [m.to, m.metadata.prep_variant]);
  const pass = (visit, over = {}) => sendPrepForCallPass({ scheduledServiceId: visit.id, holds: [false], textHolds: [false], smsRecipient: PHONE, stillOwnsClaim: owns, ...over });

  test.each([['Cockroach Treatment Service', 'cockroach'], ['Flea Control Service', 'flea'], ['Bed Bug Treatment Service', 'bed_bug']])('%s: no email on file gets the steps by text, once', async (serviceType) => {
    const visit = await book({ serviceType });
    await pass(visit);
    await pass(visit);
    expect(texts()).toEqual([[PHONE, 'standalone']]);
  });

  test('an email on file gets the guide and the short text, once', async () => {
    const visit = await book({ email: EMAIL });
    await pass(visit);
    await pass(visit);
    expect(await emails(visit)).toEqual(['cockroach']);
    expect(texts()).toEqual([[PHONE, 'companion']]);
  });

  test.each([['texts blocked on the call', { textHolds: [false, true] }], ['the consent covers another number', { smsRecipient: OTHER_PHONE }]])('%s: the email goes, the text does not', async (_, over) => {
    const visit = await book({ email: EMAIL });
    await pass(visit, over);
    expect(await emails(visit)).toEqual(['cockroach']);
    expect(texts()).toEqual([]);
  });

  test('an email still waiting for its spelling check gets nothing; the steps go by text', async () => {
    const [call] = await trx('call_log').insert({ twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100' }).returning('id');
    const visit = await book({ email: EMAIL, source_call_log_id: call.id });
    await trx('triage_items').insert(buildTriageItem({ callLogId: call.id, flag: 'email_unverified', extraction: { meta: {} }, severity: 'advisory', extraPayload: {} }));
    await pass(visit);
    expect(await emails(visit)).toEqual([]);
    expect(texts()).toEqual([[PHONE, 'standalone']]);
  });

  test('the call holds the email but its review card was never saved: still no email, the steps go by text', async () => {
    const visit = await book({ email: EMAIL });
    await pass(visit, { emailHeld: true });
    expect(await emails(visit)).toEqual([]);
    expect(texts()).toEqual([[PHONE, 'standalone']]);
  });

  test.each([
    ['held on the call', {}, { holds: [false, true] }],
    ['another pass owns the call', {}, { stillOwnsClaim: async () => false }],
    ['technician on site', { status: 'on_site' }, {}],
    ['cancelled', { status: 'cancelled' }, {}],
    ['another kind of visit', { serviceType: 'Quarterly Pest Control Service' }, {}],
  ])('%s: nothing goes', async (_, visitOver, over) => {
    const visit = await book({ email: EMAIL, ...visitOver });
    await pass(visit, over);
    expect(await emails(visit)).toEqual([]);
    expect(texts()).toEqual([]);
  });

  test('an earlier visit for the same pest means no second prep', async () => {
    const visit = await book({ email: EMAIL });
    await trx('scheduled_services').insert({
      customer_id: visit.customer_id, scheduled_date: etDateString(addETDays(new Date(), -14)), service_type: visit.service_type, status: 'completed',
      appointment_type: 'cockroach', created_at: new Date(Date.now() - 14 * 86400000),
    });
    await pass(visit);
    expect(await emails(visit)).toEqual([]);
    expect(texts()).toEqual([]);
  });

  test('the office confirm sends it; a door confirm does not; an automatic one needs the call\'s text clearance', async () => {
    const visit = await book();
    await sendPrepForOfficeConfirm(visit.id, { skipCardRequest: true });
    await sendPrepForOfficeConfirm(visit.id, { suppressCardAskWithoutClearance: true });
    expect(texts()).toEqual([]);
    await trx('scheduled_services').where({ id: visit.id }).update({ call_sms_cleared_at: new Date(), call_sms_cleared_recipient: OTHER_PHONE });
    await sendPrepForOfficeConfirm(visit.id, { suppressCardAskWithoutClearance: true });
    expect(texts()).toEqual([]);
    await sendPrepForOfficeConfirm(visit.id, {});
    expect(texts()).toEqual([[PHONE, 'standalone']]);
  });

  // The whole call pass, from the transcript to the saved visit: only the model's reply and the sender are made up.
  describe('a whole call', () => {
    const savedKey = process.env.GEMINI_API_KEY;
    let fetchSpy;
    afterEach(() => {
      fetchSpy?.mockRestore();
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    });

    async function takeCall(callOver = {}, service = 'Cockroach Treatment Service') {
      process.env.GEMINI_API_KEY = 'fixture-only';
      const sid = `CA${randomUUID().replace(/-/g, '')}`;
      const day = etDateString(addETDays(new Date(), 7));
      const heard = {
        first_name: 'Test', last_name: 'Caller', phone: PHONE, email: EMAIL, address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211',
        requested_service: service, matched_service: service, is_lead: true, is_spam: false, is_voicemail: false, call_type: 'new_inquiry',
        call_summary: 'Booked a visit.', appointment_confirmed: true, preferred_date_time: `${day} 14:00`, sms_consent_given: true,
      };
      const [customer] = await trx('customers').insert({
        first_name: 'Test', last_name: 'Caller', email: EMAIL, phone: PHONE, address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211', active: true,
      }).returning('*');
      await trx('call_log').insert({
        twilio_call_sid: sid, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100', customer_id: customer.id,
        duration_seconds: 120, recording_duration_seconds: 120, transcription_provider: 'twilio_builtin', answered_by: 'human',
        transcription: `Caller: Hi, this is Test Caller. I need a ${service}.\nAgent: We can come ${day} at 2 PM. Can we text you?\nCaller: Yes, that works.`, ...callOver,
      });
      const reply = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(heard) }] } }] };
      fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } }));
      const result = await processor.processRecording(sid);
      return { result, visits: await trx('scheduled_services').where({ customer_id: customer.id }) };
    }
    const prepTexts = () => sendCustomerMessage.mock.calls.filter(([m]) => m.metadata?.original_message_type === 'prep_info').map(([m]) => m.to);

    test('a roach visit booked on the call gets its prep', async () => {
      const { visits } = await takeCall();
      expect(visits.length).toBeGreaterThan(0);
      // The email heard on this call waits for the office to confirm it, so the steps go by text.
      expect(await emails(visits[0])).toEqual([]);
      expect(prepTexts()).toEqual([PHONE]);
    });

    test('a quarterly pest visit booked on the call gets none', async () => {
      const { visits } = await takeCall({}, 'Quarterly Pest Control Service');
      expect(visits.length).toBeGreaterThan(0);
      expect(prepTexts()).toEqual([]);
    });
  });

  test('the office confirming a booking the call left waiting sends it', async () => {
    const visit = await book();
    await runOutboundReviewConfirmHook(trx, visit);
    expect(sendCustomerMessage.mock.calls.filter(([m]) => m.metadata?.original_message_type === 'prep_info')).toHaveLength(1);
  });

  test.each([[true, 1], [false, 0]])('a visit linked to its customer after the call, texts wanted %s: %i prep text', async (sendConfirmation, count) => {
    await armLinkedVisitComms({ visit: await book(), sendConfirmation });
    expect(sendCustomerMessage.mock.calls.filter(([m]) => m.metadata?.original_message_type === 'prep_info')).toHaveLength(count);
  });

  // The other places staff book (owner 2027-01-01). Each goes through its real route or tool.
  const prepTo = () => sendCustomerMessage.mock.calls.filter(([m]) => m.metadata?.original_message_type === 'prep_info').map(([m]) => m.to);
  const settled = async (count) => {
    for (let i = 0; i < 40 && prepTo().length < count; i += 1) await new Promise((r) => { setTimeout(r, 100); });
    await new Promise((r) => { setTimeout(r, 300); });
    return prepTo();
  };
  const person = { first_name: 'Test', last_name: 'Caller', phone: PHONE, address_line1: '1 Test Way', city: 'Bradenton', state: 'FL', zip: '34211', active: true };

  test.each([['Cockroach Treatment Service', [PHONE]], ['Quarterly Pest Control Service', []]])('the Leads page books %s', async (serviceType, expected) => {
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.techRole = 'admin'; req.technician = { name: 'Office' }; next(); });
    app.use('/leads', require('../routes/admin-leads'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const [customer] = await trx('customers').insert(person).returning('*');
      const [lead] = await trx('leads').insert({ customer_id: customer.id, first_name: 'Test', phone: PHONE }).returning('*');
      const res = await fetch(`http://127.0.0.1:${server.address().port}/leads/${lead.id}/schedule-appointment`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serviceType, date: etDateString(addETDays(new Date(), 7)), time: '10:00' }),
      });
      expect([res.status, (await res.json()).error]).toEqual([200, undefined]);
      expect(await settled(expected.length)).toEqual(expected);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  test.each([['Cockroach Treatment Service', [PHONE]], ['Quarterly Pest Control Service', []]])('the portal assistant books %s', async (serviceType, expected) => {
    const [customer] = await trx('customers').insert(person).returning('*');
    const result = await require('../services/intelligence-bar/tools').executeTool('create_appointment', {
      customer_id: customer.id, scheduled_date: etDateString(addETDays(new Date(), 7)), service_type: serviceType, price: 150, _booking_price: 150, // the price the card showed
    }, {});
    expect(result).toMatchObject({ success: true });
    expect(await settled(expected.length)).toEqual(expected);
  });

  test('a quote staff accepted: the visit booked on it gets prep; one from a call or still on hold does not', async () => {
    const quote = async () => (await trx('estimates').insert({ status: 'accepted', token: randomUUID() }).returning('id'))[0].id;
    const [call] = await trx('call_log').insert({ twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100' }).returning('id');
    for (const over of [{ source_call_log_id: call.id }, { reservation_expires_at: new Date(Date.now() + 600000) }]) {
      const estimateId = await quote();
      await book({ source_estimate_id: estimateId, ...over });
      await sendPrepForStaffAccept({ estimate: { id: estimateId } });
    }
    expect(prepTo()).toEqual([]);
    const estimateId = await quote();
    await book({ source_estimate_id: estimateId });
    await sendPrepForStaffAccept({ estimate: { id: estimateId } });
    await sendPrepForStaffAccept({ estimate: { id: estimateId } });
    expect(prepTo()).toEqual([PHONE]);
  });

  test('marking a quote accepted in the office runs it', async () => {
    const visit = await book();
    const [estimate] = await trx('estimates').insert({
      status: 'sent', token: randomUUID(), customer_id: visit.customer_id, customer_name: 'Test Caller', customer_phone: PHONE, address: '1 Test Way, Bradenton, FL 34211',
      onetime_total: 350, monthly_total: 0, annual_total: 0,
      estimate_data: JSON.stringify({ result: { oneTime: { items: [{ name: 'Cockroach Treatment', service: 'cockroach', price: 350 }], total: 350 } } }),
    }).returning('id');
    await trx('scheduled_services').where({ id: visit.id }).update({ source_estimate_id: estimate.id });
    const { markEstimateAcceptedAsStaff } = require('../routes/admin-estimates');
    const reply = await markEstimateAcceptedAsStaff({ estimateId: estimate.id, body: {}, actor: { technicianId: null } });
    expect([reply.status, reply.json.error]).toEqual([200, undefined]);
    expect(await settled(1)).toEqual([PHONE]);
  });

  test('a second service the Schedule saved as its own visit gets its prep', async () => {
    const visit = await book();
    await require('../services/multi-service-booking-split').registerSplitReminders({ registerAppointment: jest.fn() }, {
      splitAppointments: [{ id: visit.id, date: etDateString(addETDays(new Date(), 7)), serviceType: visit.service_type }], customerId: visit.customer_id, windowStart: '10:00',
    });
    expect(prepTo()).toEqual([]); // the save did not wait for the send
    expect(await settled(1)).toEqual([PHONE]);
  });

  test('a failure stays inside', async () => {
    const visit = await book();
    sendCustomerMessage.mockRejectedValueOnce(new Error('down'));
    await expect(sendCallBookingPrep({ scheduledServiceId: visit.id })).resolves.toBeUndefined();
  });
});
