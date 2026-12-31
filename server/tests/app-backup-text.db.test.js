// Backup texts for app alerts (GATE_APP_BACKUP_TEXTS), on a real migrated PostgreSQL with made-up customers: the real send
// path, push fan-out, receipts and release. Only Apple and Twilio are stand-ins.
const { randomUUID } = require('node:crypto');
const express = require('express');

const mockText = jest.fn();
const mockAlert = jest.fn();
jest.mock('twilio', () => jest.fn(() => ({ messages: { create: mockText }, lookups: { v2: { phoneNumbers: () => ({ fetch: async () => ({ lineTypeIntelligence: { type: 'mobile' } }) }) } } })));
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: (...args) => mockAlert(...args), status: () => ({ configured: true }) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
// Tomorrow at noon in Florida: close enough to the database's own clock, which the bell's time comes from.
const DAY = etDateString(addETDays(new Date(), 1));
const NOON = parseETDateTime(`${DAY}T12:00`).getTime();

postgres('backup texts for app alerts', () => {
  const customerId = randomUUID();
  const visitId = randomUUID();
  const phone = '+12395550177';
  let db; let Backup; let sendCustomerMessage; let server; let subId;
  const saved = {};

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      TWILIO_ACCOUNT_SID: 'AC_backup_text', TWILIO_AUTH_TOKEN: 'double', GATE_TWILIO_SMS: 'true',
      GATE_CUSTOMER_APP_NOTIFICATIONS: 'true', GATE_APP_BACKUP_TEXTS: 'true',
    })) { saved[key] = process.env[key]; process.env[key] = value; }
    jest.useFakeTimers({ now: NOON, doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
    db = require('../models/db');
    Backup = require('../services/messaging/app-backup-text');
    ({ sendCustomerMessage } = require('../services/messaging/send-customer-message'));
    await db('customers').insert({ id: customerId, first_name: 'Sam', last_name: 'Sample', active: true, phone, email: `${customerId}@example.invalid`, pipeline_stage: 'active_customer' });
    await db('notification_prefs').insert({ customer_id: customerId, sms_enabled: true, push_enabled: true,
      en_route_channel: 'push', appointment_confirmation_channel: 'push', service_reminder_24h_channel: 'push', service_complete_channel: 'push', service_complete_channel_explicit: true });
    const app = express().use(express.json()).use('/api/alert-arrivals', require('../routes/alert-arrivals-public'));
    server = app.listen(0);
  });

  const clear = async () => {
    const threads = await db('conversations').where({ customer_id: customerId }).pluck('id');
    await db('messages').whereIn('conversation_id', threads).del();
    await db('conversations').whereIn('id', threads).del();
    for (const table of ['app_alert_arrivals', 'sms_log', 'messaging_audit_log', 'customer_interactions', 'push_subscriptions', 'service_records', 'scheduled_services']) await db(table).where({ customer_id: customerId }).del();
    await db('notifications').where({ recipient_id: customerId }).del();
  };

  // A phone that opened the app `opened` ago, and that has or has not confirmed an alert before.
  const addPhone = async ({ opened = 0, proven = true, ...row } = {}) => {
    const [{ id }] = await db('push_subscriptions').insert({ customer_id: customerId, role: 'customer', platform: 'ios', device_token: randomUUID(), subscription_data: '{}',
      active: true, updated_at: new Date(NOON - opened), alert_receipts_at: proven ? new Date(NOON - opened) : null, ...row }).returning('id');
    return id;
  };

  beforeEach(async () => {
    await clear();
    jest.setSystemTime(NOON);
    process.env.GATE_APP_BACKUP_TEXTS = 'true';
    mockText.mockReset().mockImplementation(async () => ({ sid: `SM${randomUUID().replaceAll('-', '')}` }));
    mockAlert.mockReset().mockResolvedValue({ ok: true });
    await db('scheduled_services').insert({ id: visitId, customer_id: customerId, scheduled_date: DAY, window_start: '13:00', service_type: 'Pest Control', status: 'en_route' });
    subId = await addPhone({ opened: 20 * 24 * HOUR });
  });

  afterAll(async () => {
    await new Promise((done) => { server.close(done); });
    await clear();
    await db('notification_prefs').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    jest.useRealTimers();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  const WORDS = 'Your Waves technician is on the way.';
  const send = (over = {}) => sendCustomerMessage({ to: phone, body: WORDS, channel: 'sms', audience: 'customer', purpose: 'tech_en_route', customerId, appointmentId: visitId,
    identityTrustLevel: 'phone_matches_customer', entryPoint: 'backup_text_test', metadata: { original_message_type: 'tech_en_route', notificationEventKey: randomUUID() }, ...over });
  const later = (minutes) => jest.setSystemTime(NOON + minutes * MINUTE);
  const token = (call = 0) => mockAlert.mock.calls[call][1].arrivalToken;
  const receipt = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/alert-arrivals`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const row = () => db('app_alert_arrivals').where({ customer_id: customerId }).first();

  test('an alert no phone confirms is texted once, in the same words, after its wait and not before', async () => {
    expect(await send()).toMatchObject({ sent: true, channel: 'push' });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    later(1.9);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    later(2.1);
    await Promise.all([Backup.releaseDue(), Backup.releaseDue()]);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(mockText.mock.calls[0][0]).toMatchObject({ to: phone, body: expect.stringContaining(WORDS) });
    expect(await row()).toMatchObject({ outcome: 'texted', message: null });
  });

  test('a phone that confirms the alert stops the text, and the answer is the same for a forged token', async () => {
    await send();
    const good = await receipt({ token: token() });
    const forged = await receipt({ token: `${token().slice(0, -3)}AAA` });
    expect([good.status, forged.status, (await receipt({})).status]).toEqual([204, 204, 204]);
    later(10);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome: 'arrived', message: null });
  });

  test('a forged token stops nothing', async () => {
    await send();
    await receipt({ token: `${token().slice(0, -3)}AAA` });
    later(3);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test('a confirmation that comes before the text is saved still stops it', async () => {
    mockAlert.mockImplementation(async (_device, alert) => { await Backup.recordArrival(alert.arrivalToken); return { ok: true }; });
    await send();
    later(10);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
  });

  test('other visit alerts wait five minutes', async () => {
    await db('scheduled_services').where({ id: visitId }).update({ status: 'confirmed' });
    await send({ purpose: 'appointment_confirmation', metadata: { original_message_type: 'appointment_confirmation', notificationEventKey: randomUUID() } });
    later(4.9);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    later(5.1);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['the technician arrived meanwhile', () => db('scheduled_services').where({ id: visitId }).update({ status: 'on_site' }), 3, 'visit_changed'],
    ['the visit moved', () => db('scheduled_services').where({ id: visitId }).update({ window_start: '15:00' }), 3, 'visit_changed'],
    ['the visit was cancelled', () => db('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' }), 3, 'visit_changed'],
    ['the server was down for too long', () => {}, 31, 'too_late'],
  ])('no text when %s', async (_why, change, minutes, outcome) => {
    await send();
    await change();
    later(minutes);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome, message: null });
  });

  test('two texts due together: a phone that answers while the first is sent stops the second', async () => {
    await send();
    await send();
    mockText.mockImplementationOnce(async () => {
      const open = await db('app_alert_arrivals').where({ customer_id: customerId }).whereNotNull('claimed_at').orderBy('due_at');
      expect(open).toHaveLength(2);
      await Promise.all([0, 1].map((call) => Backup.recordArrival(token(call))));
      return { sid: `SM${randomUUID().replaceAll('-', '')}` };
    });
    later(3);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect((await db('app_alert_arrivals').where({ customer_id: customerId }).pluck('outcome')).sort()).toEqual(['arrived', 'texted']);
  });

  test('switched off while the first of two is sent: the second stays unsent', async () => {
    await send();
    await send();
    mockText.mockImplementationOnce(async () => { process.env.GATE_APP_BACKUP_TEXTS = 'false'; return { sid: `SM${randomUUID().replaceAll('-', '')}` }; });
    later(3);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect((await db('app_alert_arrivals').where({ customer_id: customerId }).pluck('outcome')).sort()).toEqual(['switched_off', 'texted']);
  });

  test('a phone that answers while its own text is being prepared stops it', async () => {
    await send();
    const Sender = require('../services/messaging/send-customer-message');
    const real = Sender.sendCustomerMessage;
    const spy = jest.spyOn(Sender, 'sendCustomerMessage').mockImplementation(async (input) => { await Backup.recordArrival(token()); return real(input); });
    later(3);
    await Backup.releaseDue();
    spy.mockRestore();
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome: 'arrived', message: null, visit_state: null });
  });

  test('a watering text past its deadline is not sent, and one before it is', async () => {
    const water = async (minutes) => {
      const [record] = await db('service_records').insert({ customer_id: customerId, service_date: DAY, service_type: 'Lawn Care', status: 'completed',
        structured_notes: JSON.stringify({ lawnWateringFreeze: { wateringInstruction: { state: 'water_in', completedAt: new Date(NOON - HOUR).toISOString(), expiresAt: null, waterInBy: new Date(NOON + minutes * MINUTE).toISOString() } } }) }).returning('id');
      return send({ purpose: 'lawn_watering_instruction', body: 'Water the lawn in this afternoon.',
        metadata: { original_message_type: 'lawn_watering_instruction', notificationEventKey: randomUUID(), useCustomerChannel: true, service_record_id: record.id } });
    };
    await water(4);
    await water(30);
    expect(mockAlert).toHaveBeenCalledTimes(2);
    later(6);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect((await db('app_alert_arrivals').where({ customer_id: customerId }).pluck('outcome')).sort()).toEqual(['texted', 'too_late']);
  });

  test('no text when another visit it speaks for moved, or the customer’s number changed', async () => {
    const otherId = randomUUID();
    await db('scheduled_services').insert({ id: otherId, customer_id: customerId, scheduled_date: DAY, window_start: '14:00', service_type: 'Lawn Care', status: 'confirmed' });
    await send({ metadata: { original_message_type: 'tech_en_route', notificationEventKey: randomUUID(), linked_scheduled_service_ids: [visitId, otherId] } });
    await db('scheduled_services').where({ id: otherId }).update({ window_start: '16:00' });
    later(3);
    await Backup.releaseDue();
    expect(await row()).toMatchObject({ outcome: 'visit_changed' });

    await db('app_alert_arrivals').where({ customer_id: customerId }).del();
    await send();
    await db('customers').where({ id: customerId }).update({ phone: '+12395550178' });
    later(6);
    await Backup.releaseDue();
    await db('customers').where({ id: customerId }).update({ phone });
    expect(await row()).toMatchObject({ outcome: 'visit_changed' });
    expect(mockText).not.toHaveBeenCalled();
  });

  test('no text when the technician arrived while the on-the-way alert was going out', async () => {
    mockAlert.mockImplementation(async () => { await db('scheduled_services').where({ id: visitId }).update({ status: 'on_site' }); return { ok: true }; });
    await send();
    later(3);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome: 'visit_changed' });
  });

  test('switched off, the address answers the same however often it is asked; switched on, it is limited', async () => {
    const statuses = async () => [...new Set(await Promise.all(Array.from({ length: 65 }, async () => (await receipt({ token: 'x' })).status)))].sort();
    process.env.GATE_APP_BACKUP_TEXTS = 'false';
    expect(await statuses()).toEqual([204]);
    process.env.GATE_APP_BACKUP_TEXTS = 'true';
    expect(await statuses()).toEqual([204, 429]);
  });

  test('no text after 8 PM, however it came to be late', async () => {
    jest.setSystemTime(parseETDateTime(`${DAY}T19:50`));
    await send();
    jest.setSystemTime(parseETDateTime(`${DAY}T20:01`));
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome: 'after_hours' });
  });

  test('a text the phone company turned away for a moment is tried again; one that may have gone out is not', async () => {
    await send();
    mockText.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429, code: 20429 }));
    later(3);
    await Backup.releaseDue();
    expect(await row()).toMatchObject({ settled_at: null, claimed_at: null });
    later(5);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(2);
    expect(await row()).toMatchObject({ outcome: 'texted' });
  });

  test('a customer who turned texts off after the alert gets none', async () => {
    await send();
    await db('notification_prefs').where({ customer_id: customerId }).update({ sms_enabled: false });
    later(3);
    await Backup.releaseDue();
    await db('notification_prefs').where({ customer_id: customerId }).update({ sms_enabled: true });
    expect(mockText).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ outcome: 'refused' });
  });

  test('an alert whose text could not follow by 8 PM keeps the 72 hour rule', async () => {
    jest.setSystemTime(parseETDateTime(`${DAY}T19:58`));
    expect(await send()).toMatchObject({ sent: true, requestedChannel: 'push' });
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test('a phone that never confirmed an alert keeps the 72 hour rule, and its first receipt changes that', async () => {
    await db('push_subscriptions').where({ id: subId }).update({ alert_receipts_at: null });
    await send();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);

    await db('push_subscriptions').where({ id: subId }).update({ updated_at: new Date(NOON - HOUR) });
    await send();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    later(10);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);

    expect(await Backup.promisesText(customerId)).toBe(false);
    await receipt({ token: token() });
    expect(await Backup.promisesText(customerId)).toBe(true);
  });

  test('a phone last registered over 120 days ago is not trusted', async () => {
    await db('push_subscriptions').where({ id: subId }).update({ updated_at: new Date(NOON - 121 * 24 * HOUR) });
    await send();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test('a contact’s phone is never asked and never counts', async () => {
    await db('push_subscriptions').where({ id: subId }).update({ contact_phone_key: '2395550188' });
    await send();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test('switched off: no token, a stale phone gets a text now, and nothing waits', async () => {
    process.env.GATE_APP_BACKUP_TEXTS = 'false';
    await send();
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);

    await db('push_subscriptions').where({ id: subId }).update({ updated_at: new Date(NOON) });
    await send();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(token()).toBeUndefined();
    later(10);
    await Backup.releaseDue();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(await row()).toBeUndefined();
  });

  test('switched off while a text waits: it is not sent', async () => {
    await send();
    process.env.GATE_APP_BACKUP_TEXTS = 'false';
    later(3);
    await Backup.releaseDue();
    expect(mockText).not.toHaveBeenCalled();
  });
});

test('bills, payments and requests never wait for a receipt', () => {
  process.env.GATE_APP_BACKUP_TEXTS = 'true';
  const { confirmingSince } = require('../services/messaging/app-backup-text');
  const kinds = ['invoice', 'payment_link', 'receipt', 'late_payment', 'autopay', 'service_complete_with_invoice', 'service_complete_paid_receipt', 'service_report_v1_with_invoice', 'service_request_updated'];
  expect(kinds.filter((kind) => confirmingSince(kind, NOON))).toEqual([]);
  expect(confirmingSince('tech_arrived', NOON)).toBeInstanceOf(Date);
  delete process.env.GATE_APP_BACKUP_TEXTS;
});

test('an iPhone alert wakes the receipt extension only when it carries a token', () => {
  const { buildApnsPayload } = jest.requireActual('../services/apns');
  expect(buildApnsPayload({ title: 'A', arrivalToken: 't' })).toMatchObject({ arrivalToken: 't', aps: { 'mutable-content': 1 } });
  expect(buildApnsPayload({ title: 'A' }).aps['mutable-content']).toBeUndefined();
});
