/**
 * Handled alerts leave the iPhone screen, on real PostgreSQL (owner 2026-12-23). DB-gated: skips without DATABASE_URL,
 * runs in CI. Rows are synthetic and removed afterwards; Apple is mocked, so nothing is sent.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: jest.fn(async () => ({ ok: true })) }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const apns = require('../services/apns');
const logger = require('../services/logger');
const push = require('../services/push-notifications');
const { alertRef, handledAlerts, clearHandledAlerts } = require('../services/shown-alerts');
const { etDateString } = require('../utils/datetime-et');

describeDb('handled alerts leave the iPhone screen', () => {
  const techs = [];
  const bells = [];
  const customers = [];
  const makePhone = async (data = { clears_alerts: true }) => {
    const id = randomUUID();
    techs.push(id);
    await db('technicians').insert({ id, name: `QA ${id.slice(0, 8)}`, email: `qa-${id.slice(0, 8)}@example.invalid`, role: 'admin', active: true });
    const { auth_token_version: version } = await db('technicians').where({ id }).first('auth_token_version');
    await db('push_subscriptions').insert({
      admin_user_id: id, role: 'admin', platform: 'ios', device_token: randomUUID().replace(/-/g, '').repeat(2), active: true, staff_token_version: version,
      subscription_data: JSON.stringify({ topic: apns.STAFF_APP_BUNDLE_ID, environment: 'production', ...data }),
    });
    return id;
  };
  const makeBell = async (extra = {}) => {
    const [{ id }] = await db('notifications').insert({ recipient_type: 'admin', category: 'qa', title: 'QA', ...extra }).returning('id');
    bells.push(id);
    return id;
  };
  const makeCard = async (technicianId, extra = {}) => {
    const [{ id }] = await db('tech_notifications').insert({ technician_id: technicianId, type: 'tech_line_sms', message: 'QA', payload: '{}', ...extra }).returning('id');
    return id;
  };
  // Sends an alert and answers with the key the phone got.
  const send = async (techId, ref) => {
    await push.sendToAdminUser(techId, { title: 'QA', body: '', alertRef: ref });
    const [, sent] = apns.send.mock.calls.at(-1);
    expect(sent).not.toHaveProperty('alertRef');
    return sent.alertKey;
  };
  const takenDown = () => apns.send.mock.calls.filter(([, sent]) => sent.clearAlerts).flatMap(([, sent]) => sent.clearAlerts);

  beforeEach(() => jest.clearAllMocks());
  afterEach(() => expect(logger.warn.mock.calls.flat().join(' ')).not.toContain('shown-alerts'));
  afterAll(async () => {
    await db('staff_chat_messages').whereIn('technician_id', techs).del();
    await db('tech_notifications').whereIn('technician_id', techs).del();
    await db('scheduled_services').whereIn('technician_id', techs).del();
    await db('customers').whereIn('id', customers).del();
    await db('notifications').whereIn('id', bells).del();
    await db('push_subscriptions').whereIn('admin_user_id', techs).del();
    await db('technicians').whereIn('id', techs).del();
    await db.destroy();
  });

  test.each([['read', 'read_at'], ['done', 'done_at']])('a bell alert goes once it is %s, once, and one still open stays', async (_, column) => {
    const tech = await makePhone();
    const [handled, open] = [await makeBell(), await makeBell()];
    const [key, openKey] = [await send(tech, alertRef('bell', handled)), await send(tech, alertRef('bell', open))];
    await clearHandledAlerts();
    expect(takenDown()).toEqual([]);
    await db('notifications').where({ id: handled }).update({ [column]: new Date() });
    await clearHandledAlerts();
    await clearHandledAlerts();
    expect(takenDown()).toEqual([key]);
    expect(await handledAlerts(tech, [key, openKey])).toEqual([key]);
  });

  test('Apple down for now: the same alert is tried again after the wait, not before', async () => {
    const tech = await makePhone();
    const bell = await makeBell();
    const key = await send(tech, alertRef('bell', bell));
    await db('notifications').where({ id: bell }).update({ read_at: new Date() });
    apns.send.mockResolvedValueOnce({ ok: false, reason: 'ServiceUnavailable', retryable: true, retryAfterMs: 900000 });
    await clearHandledAlerts();
    await clearHandledAlerts();
    expect(takenDown()).toEqual([key]);
    await db('push_shown_alerts').where({ id: key }).update({ retry_at: new Date(Date.now() - 1000) });
    await clearHandledAlerts();
    await clearHandledAlerts();
    expect(takenDown()).toEqual([key, key]);
  });

  test('a technician card goes when dismissed; a bundle only when every card is', async () => {
    const tech = await makePhone();
    const ids = [await makeCard(tech), await makeCard(tech)];
    const [one, both] = [await send(tech, alertRef('card', ids[0])), await send(tech, alertRef('card', ids))];
    await db('tech_notifications').where({ id: ids[0] }).update({ dismissed_at: new Date() });
    await clearHandledAlerts();
    expect(takenDown()).toEqual([one]);
    await db('tech_notifications').where({ id: ids[1] }).update({ read: true });
    await clearHandledAlerts();
    expect(takenDown()).toEqual([one, both]);
  });

  test('a text on the technician\'s line goes once a person texts that customer back or reaches them by phone, from any line; an automatic text, an earlier one and a reply to another customer on the number do not (owner 2026-12-24)', async () => {
    const tech = await makePhone();
    const minutesAgo = (m) => new Date(Date.now() - m * 60000);
    const phones = [];
    const card = async () => {
      const [customer, phone] = [randomUUID(), `+1941${String(Math.random()).slice(2, 9)}`];
      customers.push(customer);
      phones.push(phone);
      await db('customers').insert({ id: customer, first_name: 'Tom', last_name: 'Placeholder', phone });
      const id = await makeCard(tech, { created_at: minutesAgo(30), payload: JSON.stringify({ from: phone, customer_id: customer }) });
      return { customer, phone, key: await send(tech, alertRef('card', id)) };
    };
    const reply = (c, over = {}) => db('sms_log').insert({ direction: 'outbound', from_phone: '+19412975749', to_phone: c.phone, customer_id: c.customer, message_body: 'QA',
      message_type: 'manual', status: 'delivered', twilio_sid: `SM${randomUUID().replace(/-/g, '')}`, metadata: JSON.stringify({ human_authored: true }), created_at: minutesAgo(5), ...over });
    const [texted, called, automatic, earlier, other, held, outreach] = [await card(), await card(), await card(), await card(), await card(), await card(), await card()];
    customers.push(randomUUID());
    await db('customers').insert({ id: customers.at(-1), first_name: 'Pat', last_name: 'Placeholder', phone: other.phone });
    try {
      await reply(texted);
      await db('call_log').insert({ direction: 'inbound', from_phone: called.phone, to_phone: '+19412975749', customer_id: called.customer, status: 'completed', answered_by: 'human',
        twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, created_at: minutesAgo(10), duration_seconds: 90 });
      // The office answered, held the caller and sent them to voicemail before the text; the recording ended after it.
      await db('call_log').insert({ direction: 'inbound', from_phone: held.phone, to_phone: '+19412975749', customer_id: held.customer, status: 'completed', answered_by: 'human',
        twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, created_at: minutesAgo(40), duration_seconds: 900,
        metadata: JSON.stringify({ conference_path: { hold: { open: false, voicemail_at: minutesAgo(35).toISOString(), voicemail_reason: 'timeout' } } }) });
      await reply(automatic, { message_type: 'review_request', metadata: '{}' });
      // The office approved a message of its own, with no inbound text behind it.
      await reply(outreach, { message_type: 'ai_approved' });
      await db('message_drafts').insert({ customer_id: outreach.customer, status: 'pending', intent: 'click_followup', sent_at: minutesAgo(5) });
      await reply(earlier, { created_at: minutesAgo(45) });
      await reply(other, { customer_id: customers.at(-1) });
      expect((await handledAlerts(tech, [texted, called, automatic, earlier, other, held, outreach].map((c) => c.key))).sort()).toEqual([texted.key, called.key].sort());
    } finally {
      await db('message_drafts').whereIn('customer_id', customers).del();
      await db('sms_log').whereIn('to_phone', phones).del();
      await db('call_log').whereIn('from_phone', phones).del();
    }
  });

  test('a win goes after the four days Today shows it', async () => {
    const tech = await makePhone();
    const card = await makeCard(tech, { type: 'scoreboard_win' });
    const key = await send(tech, alertRef('card', card));
    expect(await handledAlerts(tech, [key])).toEqual([]);
    await db('tech_notifications').where({ id: card }).update({ created_at: new Date(Date.now() - 97 * 3600000) });
    expect(await handledAlerts(tech, [key])).toEqual([key]);
  });

  test('"Finish Tom S.?" goes when the visit is closed out', async () => {
    const tech = await makePhone();
    const [customer, visit] = [randomUUID(), randomUUID()];
    customers.push(customer);
    await db('customers').insert({ id: customer, first_name: 'Tom', last_name: 'Placeholder', phone: `+1941${String(Math.random()).slice(2, 9)}` });
    await db('scheduled_services').insert({
      id: visit, technician_id: tech, customer_id: customer, scheduled_date: etDateString(new Date()), service_type: 'Fixture Pest', status: 'on_site', arrived_at: new Date(),
    });
    const { arrival } = await db('scheduled_services').where({ id: visit }).first(db.raw(`${require('../services/tech-notice-scope').arrivalSql('scheduled_services')} AS arrival`));
    const card = await makeCard(tech, { type: 'truck_left_stop', payload: JSON.stringify({ visit_id: visit, scheduled_date: etDateString(new Date()), arrival }) });
    const key = await send(tech, alertRef('card', card));
    expect(await handledAlerts(tech, [key])).toEqual([]);
    await db('scheduled_services').where({ id: visit }).update({ status: 'completed' });
    expect(await handledAlerts(tech, [key])).toEqual([key]);
    // The open page took it down: no background push.
    await clearHandledAlerts();
    expect(takenDown()).toEqual([]);
  });

  test('a staff chat question goes when read, an answer when "Got it"', async () => {
    const tech = await makePhone();
    const message = async (sender) => (await db('staff_chat_messages')
      .insert({ technician_id: tech, sender, sender_id: tech, client_id: randomUUID(), body: 'QA', photos: '[]' }).returning('id'))[0].id;
    const [question, reply] = [await message('technician'), await message('owner')];
    const keys = [await send(tech, alertRef('chat', question)), await send(tech, alertRef('chat', reply))];
    await db('staff_chat_messages').where({ id: question }).update({ read_at: new Date() });
    await db('staff_chat_messages').where({ id: reply }).update({ read_at: new Date() });
    expect(await handledAlerts(tech, keys)).toEqual([keys[0]]);
    await db('staff_chat_messages').where({ id: reply }).update({ acked_at: new Date() });
    expect((await handledAlerts(tech, keys)).sort()).toEqual([...keys].sort());
  });

  test('an alert rung again keeps its new banner', async () => {
    const tech = await makePhone();
    const bell = await makeBell();
    const first = await send(tech, alertRef('bell', bell));
    await db('notifications').where({ id: bell }).update({ read_at: new Date() });
    await clearHandledAlerts();
    await db('notifications').where({ id: bell }).update({ read_at: null });
    const second = await send(tech, alertRef('bell', bell));
    expect(second).not.toBe(first);
    await clearHandledAlerts();
    expect(takenDown()).toEqual([first]);
  });

  test('gets no key: an older app, nothing open behind it, or nothing named. Another person\'s and unknown keys stay', async () => {
    const [older, tech] = [await makePhone({}), await makePhone()];
    const bell = await makeBell();
    expect(await send(older, alertRef('bell', bell))).toBeUndefined();
    expect(await send(tech, alertRef('bell', await makeBell({ read_at: new Date() })))).toBeUndefined();
    expect(await send(tech, alertRef('bell', []))).toBeUndefined();
    const key = await send(tech, alertRef('bell', bell));
    await db('notifications').where({ id: bell }).update({ read_at: new Date() });
    expect(await handledAlerts(older, [key])).toEqual([]);
    expect(await handledAlerts(tech, [randomUUID(), 'not-a-key', key])).toEqual([key]);
  });

  test('the background push shows nothing', () => {
    expect(apns.buildApnsPayload({ clearAlerts: ['k'] })).toEqual({ aps: { 'content-available': 1 }, clearAlerts: ['k'] });
  });
});
