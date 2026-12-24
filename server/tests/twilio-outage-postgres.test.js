/**
 * One alert per texting outage on real PostgreSQL (owner 2026-12-24, twilio-failure-alerts.js outageAlert). DB-gated: skips
 * without DATABASE_URL. Rows are synthetic and removed afterwards; pushes are mocked, so nothing is sent.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ ...jest.requireActual('../services/push-notifications'), sendToAdminUsers: jest.fn(async () => ({ sent: 1, subscriptions: 1 })) }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const PushService = require('../services/push-notifications');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');

describeDb('one alert per texting outage', () => {
  const admin = randomUUID();
  const since = new Date();
  const rows = () => db('notifications').whereRaw("metadata->>'triggerKey' = 'twilio_failure'").where('created_at', '>=', since).orderBy('created_at');
  const fail = (n, over = {}) => alertTwilioFailure({
    channel: 'sms', direction: 'outbound', status: 'failed', sid: `SM${randomUUID()}`, errorCode: '30008', from: '+15555550100', to: `+1555555${String(n).padStart(4, '0')}`, ...over,
  });
  const clean = async () => {
    await rows().del();
    await db('twilio_alert_dedupe').where('last_alerted_at', '>=', since).del();
    PushService.sendToAdminUsers.mockClear();
  };
  beforeAll(() => db('technicians').insert({ id: admin, name: 'QA Admin', role: 'admin', active: true }));
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await db('technicians').where({ id: admin }).del();
    await db.destroy();
  });

  test('the third number in an hour opens one alert that counts the rest and rings once', async () => {
    for (const n of [201, 202, 203, 204, 205]) await fail(n);
    const written = await rows();
    expect(written).toHaveLength(3);
    expect(written[2]).toMatchObject({ title: '5 texts did not go out', read_at: null });
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(3);
  });

  test('an open outage stays quiet for someone who gets the push but not the list entry', async () => {
    for (const n of [201, 202, 203]) await fail(n);
    await db('notification_preferences').insert({ admin_user_id: admin, trigger_key: 'twilio_failure', push_enabled: true, bell_enabled: false });
    await fail(204);
    await db('notification_preferences').where({ admin_user_id: admin }).del();
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(3);
  });

  test('an outage a person marked done does not swallow the next one', async () => {
    for (const n of [201, 202, 203]) await fail(n);
    await db('notifications').where({ id: (await rows())[2].id }).update({ done_at: new Date() });
    await fail(204);
    expect(await rows()).toHaveLength(4);
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(4);
  });

  test('failures arriving together share one outage alert, which rings once', async () => {
    for (const n of [201, 202]) await fail(n);
    await Promise.all([203, 204, 205, 206].map((n) => fail(n)));
    const written = await rows();
    expect(written).toHaveLength(3);
    expect(written[2].title).toBe('6 texts did not go out');
    expect(PushService.sendToAdminUsers).toHaveBeenCalledTimes(3);
  });

  test('one number failing in several ways is not an outage', async () => {
    for (const errorCode of ['30007', '30008', '30001', '30002']) await fail(201, { errorCode });
    expect((await rows()).filter((row) => /did not go out/.test(row.title))).toEqual([]);
  });

  test('people who did not pick up are not an outage', async () => {
    for (const n of [201, 202, 203, 204]) await fail(n, { channel: 'voice', status: n % 2 ? 'no-answer' : 'busy', errorCode: undefined });
    await fail(205, { channel: 'voice', errorCode: undefined });
    expect((await rows()).filter((row) => /did not go out/.test(row.title))).toEqual([]);
  });

  test('the App Review demo account never counts', async () => {
    const { outageAlert } = require('../services/twilio-failure-alerts')._test;
    for (const n of [201, 202, 203]) await fail(n);
    const failure = { channel: 'sms', direction: 'outbound', status: 'failed', toPhone: '+15555550209' };
    expect(await outageAlert(failure)).toMatchObject({ payload: { outageCount: 1 } });
    expect(await outageAlert({ ...failure, customerId: '3274944a-f509-413c-9dee-a8b0cdb16493' })).toBeNull();
  });

  test('dead numbers and calls coming in are not an outage: each alerts by itself', async () => {
    for (const n of [201, 202, 203, 204]) await fail(n, { errorCode: '30005' });
    for (const n of [205, 206, 207]) await fail(n, { channel: 'voice', direction: 'inbound', from: `+15555550${n}`, to: '+15555550100' });
    expect((await rows()).filter((row) => /did not go out/.test(row.title))).toEqual([]);
    expect(await rows()).toHaveLength(7);
  });
});
