/**
 * Technician alerts off (tech-alerts.js, GATE_TECH_ALERTS; owner 2026-12-26 "techs get nothing, only alerts are admin
 * alerts for now"), on real PostgreSQL: no card, no banner, one admin notification per event. DB-gated: skips without
 * DATABASE_URL, runs in CI. Every row is synthetic and removed afterwards; Apple's service is mocked, so nothing is sent.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(), isKnownOwnerPhone: jest.fn(() => true) }));

jest.mock('web-push', () => ({ ...jest.requireActual('web-push'), sendNotification: jest.fn(async () => ({ statusCode: 201 })) }));

// Schedule banners rest from 9 PM to 7 AM (owner 2026-12-27); this suite runs at any hour, so the hour is set.
let mockHour = 12;
jest.mock('../utils/datetime-et', () => {
  const actual = jest.requireActual('../utils/datetime-et');
  return { ...actual, etParts: (date) => ({ ...actual.etParts(date), hour: mockHour }) };
});

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');

// A private clone or CI's own database only: it books visits and signs in fixture phones.
if (!SKIP) {
  const { hostname, pathname } = new URL(process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(hostname) || !(pathname.startsWith('/waves_qa_') || (process.env.CI === 'true' && pathname === '/waves_test'))) {
    throw new Error('Use a private waves_qa_ database or the isolated CI database');
  }
}
const db = require('../models/db');
const apns = require('../services/apns');
const logger = require('../services/logger');
const TwilioService = require('../services/twilio');
const push = require('../services/push-notifications');
const visits = require('../services/tech-visit-notifications');
const { hideTurnedOffCards } = require('../services/alert-choice-scope');
const { deliverBlockReminder } = require('../services/schedule-block-reminders');
const { sendClockNotices } = require('../services/time-tracking-crons');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const TOMORROW = etDateString(addETDays(new Date(), 1));
const NEXT_WEEK = etDateString(addETDays(new Date(), 8));
const SIGNED_IN = { topic: require('../services/apns').STAFF_APP_BUNDLE_ID, session_exp: Math.floor(Date.now() / 1000) + 86400, session_jti: 'qa-signed-in' };
const LATER = () => new Date(Date.now() + 10 * 60000);

describeDb('technician alerts off', () => {
  const saved = {};
  const techIds = [];
  const customerIds = [];
  const visitIds = [];

  const person = async (role, name) => {
    const id = randomUUID();
    techIds.push(id);
    await db('technicians').insert({
      id, name, role, email: `qa-${id.slice(0, 8)}@example.invalid`, active: true, employment_status: 'active', field_dispatchable: true, auth_token_version: 1,
    });
    await db('push_subscriptions').insert({ admin_user_id: id, role, platform: 'ios', device_token: `qa-${id}`, active: true, staff_token_version: 1, subscription_data: JSON.stringify(SIGNED_IN) });
    return id;
  };
  const visit = async (technicianId, last, date = TOMORROW) => {
    const customerId = randomUUID();
    const id = randomUUID();
    customerIds.push(customerId);
    visitIds.push(id);
    await db('customers').insert({ id: customerId, first_name: 'Fixture', last_name: last, phone: testPhone(), address_line1: '100 Test Lane' });
    await db('scheduled_services').insert({
      id, customer_id: customerId, technician_id: technicianId, scheduled_date: date, status: 'confirmed', service_type: 'Fixture Pest', window_start: '09:00', window_end: '11:00',
    });
    return id;
  };
  const cards = (id) => db('tech_notifications').where({ technician_id: id });
  const told = (id) => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'technicianId' = ?", [id]).orderBy('created_at');
  // The banner leaves after the row is saved, on its own: wait for every one that started.
  const banner = jest.spyOn(require('../services/bell-banners'), 'bannerAfterWrite');
  const settle = async () => {
    await Promise.all(banner.mock.results.map(({ value }) => value));
    await new Promise((resolve) => { setTimeout(resolve, 400); });
  };
  const banners = (id) => apns.send.mock.calls.filter(([token]) => token === `qa-${id}`).map(([, shown]) => shown);
  const moved = (visitId, technicianId, actorId = null) => visits.notifyTechVisitChange({
    visitId, kind: 'rescheduled', technicianId, actorId, previous: { date: etDateString(), windowStart: '13:00', windowEnd: '15:00' },
  });

  let admin;
  let tech;
  beforeAll(() => {
    for (const name of ['GATE_TECH_ALERTS', 'GATE_TECH_VISIT_NOTIFICATIONS']) saved[name] = process.env[name];
    process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
  });
  beforeEach(async () => {
    delete process.env.GATE_TECH_ALERTS;
    mockHour = 12;
    jest.clearAllMocks();
    admin = await person('admin', 'Avery Office');
    tech = await person('technician', 'Terry Field');
  });
  afterEach(async () => {
    await settle();
    await db('notifications').whereRaw("metadata->>'technicianId' = ANY(?::text[])", [techIds]).del();
    await db('tech_notifications').whereIn('technician_id', techIds).del();
    await db('scheduled_services').whereIn('id', visitIds.splice(0)).del();
    await db('customers').whereIn('id', customerIds.splice(0)).del();
    await db('push_subscriptions').whereIn('admin_user_id', techIds).del();
    await db('technicians').whereIn('id', techIds.splice(0)).del();
  });
  afterAll(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db.destroy();
  });

  test('a moved visit: the technician sees and hears nothing, and the admin gets one notification that names both', async () => {
    const id = await visit(tech, 'Alpha');
    expect(await moved(id, tech)).toEqual({ sent: true });
    await visits.flushBundledPushes({ now: LATER() });
    await visits.flushBundledPushes({ now: LATER() });
    await settle();

    expect(await cards(tech)).toHaveLength(1); // kept for the rules that read it
    expect(await hideTurnedOffCards(cards(tech), tech)).toEqual([]);
    expect(banners(tech)).toEqual([]);
    const rows = await told(tech);
    expect(rows.map((row) => row.title)).toEqual(["Schedule — Fixture Alpha's visit moved"]);
    expect(rows[0].body).toMatch(/^Terry's route, Fixture Pest, .*9–11 AM, was /);
    expect(rows[0].link).toContain(`appointment=${id}`);
    expect(banners(admin).map((shown) => shown.title)).toEqual(["Schedule — Fixture Alpha's visit moved"]);
  });

  test('an admin who drives the route hears of it once, as an admin', async () => {
    const id = await visit(admin, 'Alpha');
    await moved(id, admin);
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    expect(await told(admin)).toHaveLength(1);
    expect(banners(admin).map((shown) => shown.title)).toEqual(["Schedule — Fixture Alpha's visit moved"]);
    expect(await hideTurnedOffCards(cards(admin), admin)).toEqual([]);
  });

  test('several changes at once are one notification, and changes after tomorrow wait in the bell with no banner', async () => {
    for (const last of ['Alpha', 'Bravo']) await moved(await visit(tech, last), tech);
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    expect((await told(tech)).map((row) => row.title)).toEqual(["Schedule — 2 visits moved, Terry's route"]);
    expect(banners(admin)).toHaveLength(1);

    const other = await person('technician', 'Riley Field');
    const id = await visit(other, 'Charlie', NEXT_WEEK);
    await visits.notifyTechVisitChange({ visitId: id, kind: 'assigned', technicianId: other });
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    expect((await told(other)).map((row) => row.title)).toEqual(["Schedule — Fixture Charlie's visit is now on Riley's route"]);
    expect(banners(admin)).toHaveLength(1);
  });

  test('an auto-dispatch run is one notification for every technician it moved, and the next run does not repeat it', async () => {
    const other = await person('technician', 'Riley Field');
    const runId = randomUUID();
    const ids = [[await visit(tech, 'Alpha'), tech], [await visit(tech, 'Bravo'), tech], [await visit(other, 'Charlie'), other]];
    await visits.beginAutoDispatchRun(runId);
    for (const [id, technicianId] of ids) await moved(id, technicianId, 'auto_dispatch');
    // The third visit changed hands: two cards, one visit.
    await visits.notifyTechVisitChange({ visitId: ids[2][0], kind: 'assigned', technicianId: other, actorId: 'auto_dispatch' });
    await visits.pushAutoDispatchSummary({ runId });
    await visits.beginAutoDispatchRun(randomUUID());
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    const rows = [...await told(tech), ...await told(other)];
    expect(rows.map((row) => row.title)).toEqual(['Schedule — auto-dispatch moved 3 visits']);
    expect(rows[0].body).toMatch(/Fixture Alpha/);
    expect(banners(admin)).toHaveLength(1);
    expect([...banners(tech), ...banners(other)]).toEqual([]);
  });

  test("leave now: the owner's own stop is one admin notification; another technician's rings only the late bell the office has", async () => {
    const access = jest.spyOn(require('../services/intelligence-bar/ib-access'), 'isFullAccessEmail').mockReturnValue(true);
    const window = { start_at: new Date(Date.now() - 105 * 60000).toISOString(), end_at: new Date(Date.now() + 15 * 60000).toISOString() };
    const notice = (technicianId, visitId) => ({
      technicianId, visitId, stage: 1, promisedWindow: window, cardId: randomUUID(), pushTitle: 'Leave now for your visit', pushBody: 'Fixture Pest', customer: 'Fixture Alpha', url: '/admin/dispatch?tab=schedule',
    });
    const own = notice(admin, await visit(admin, 'Alpha'));
    await visits.pushTrackingNotice(own, { checkCurrent: async () => false }); // arrived meanwhile
    expect(await told(admin)).toEqual([]);
    await visits.pushTrackingNotice(own);
    await visits.pushTrackingNotice(own);
    // Back on this route later, on the same card: a new late stop.
    await visits.pushTrackingNotice({ ...own, revivedAt: new Date(), promisedWindow: { ...window, end_at: new Date(Date.now() - 60000).toISOString() } });
    await visits.pushTrackingNotice(notice(tech, await visit(tech, 'Bravo')));
    await settle();
    access.mockRestore();
    expect((await told(admin)).map((row) => row.title)).toEqual(['Schedule — leave now for Fixture Alpha', 'Schedule — arrival window passed for Fixture Alpha']);
    expect(await told(tech)).toEqual([]);
    // Arrived: both notices close with the card.
    await require('../services/tech-alerts').closeOfficeLateStop(db, own.cardId, new Date());
    expect((await told(admin)).every((row) => row.done_at)).toBe(true);
    expect(banners(admin)).toHaveLength(2);
    expect(banners(tech)).toEqual([]);
  });

  test('one stop with three services is one leave now; another home is its own; both also ring before 7 AM', async () => {
    const access = jest.spyOn(require('../services/intelligence-bar/ib-access'), 'isFullAccessEmail').mockReturnValue(true);
    mockHour = 6;
    const first = await visit(admin, 'Alpha');
    const { customer_id: customerId, ...same } = await db('scheduled_services').where({ id: first }).first('customer_id', 'technician_id', 'scheduled_date', 'status', 'window_start', 'window_end');
    const sibling = async (over = {}) => {
      const id = randomUUID();
      visitIds.push(id);
      await db('scheduled_services').insert({ ...same, ...over, id, customer_id: customerId, service_type: 'Fixture Lawn' });
      return id;
    };
    const stops = [first, await sibling({ service_address_line2: '' }), await sibling(), await sibling({ service_address_line1: '200 Other Lane' })];
    await Promise.all(stops.map((visitId) => visits.pushTrackingNotice({
      technicianId: admin, visitId, stage: 1, cardId: randomUUID(), pushTitle: 'Leave now for your visit', pushBody: 'Fixture', customer: 'Fixture Alpha', url: '/admin/dispatch?tab=schedule',
      promisedWindow: { start_at: new Date(Date.now() - 105 * 60000).toISOString(), end_at: new Date(Date.now() + 15 * 60000).toISOString() },
    })));
    await settle();
    access.mockRestore();
    expect(await told(admin)).toHaveLength(2);
    expect(banners(admin)).toHaveLength(2);
  });

  test('a window already missed is saved before 7 AM and rings no phone', async () => {
    const access = jest.spyOn(require('../services/intelligence-bar/ib-access'), 'isFullAccessEmail').mockReturnValue(true);
    mockHour = 6;
    await visits.pushTrackingNotice({
      technicianId: admin, visitId: await visit(admin, 'Alpha'), stage: 1, cardId: randomUUID(), pushTitle: 'Late', pushBody: 'Fixture', customer: 'Fixture Alpha', url: '/admin/dispatch?tab=schedule',
      promisedWindow: { start_at: new Date(Date.now() - 125 * 60000).toISOString(), end_at: new Date(Date.now() - 5 * 60000).toISOString() },
    });
    await settle();
    access.mockRestore();
    expect(await told(admin)).toHaveLength(1);
    expect(banners(admin)).toEqual([]);
  });

  test('a routine change at 4 AM is saved and rings no phone', async () => {
    mockHour = 4;
    await moved(await visit(tech, 'Alpha'), tech);
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    expect(await told(tech)).toHaveLength(1);
    expect(banners(admin)).toEqual([]);
  });

  test.each([['old', { session_exp: 1 }], ['ended', { session_jti: 'qa-signed-out' }]])('a phone whose sign-in is %s shows that something changed, never whose visit', async (_name, session) => {
    await db('staff_revoked_tokens').insert({ jti: 'qa-signed-out', technician_id: admin, expires_at: LATER() });
    await db('push_subscriptions').where({ admin_user_id: admin }).update({ subscription_data: JSON.stringify({ ...SIGNED_IN, ...session }) });
    await moved(await visit(tech, 'Alpha'), tech);
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    await db('staff_revoked_tokens').where({ jti: 'qa-signed-out' }).del();
    expect(banners(admin).map(({ title, body }) => ({ title, body }))).toEqual([{ title: 'Schedule — a route or clock change', body: 'Open Waves Admin to see it.' }]);
    expect((await told(tech))[0].title).toBe("Schedule — Fixture Alpha's visit moved");
  });

  test('a visit that could not be checked again is told without its details', async () => {
    await moved(await visit(tech, 'Alpha'), tech);
    const cards = await db('tech_notifications').where({ technician_id: tech });
    await db('tech_notifications').whereIn('id', cards.map((row) => row.id)).update({ payload: db.raw("jsonb_set(payload::jsonb, '{visit_id}', '\"not-a-visit\"')") });
    await visits.flushBundledPushes({ now: LATER() });
    const [row] = await told(tech);
    expect(row.title).toBe("Schedule — A customer's visit moved");
    expect(JSON.stringify(row)).not.toMatch(/Fixture/);
  });

  test('a change that joins a bundle already told is told too', async () => {
    await moved(await visit(tech, 'Alpha'), tech);
    const [first] = await cards(tech);
    await visits.flushBundledPushes({ now: LATER() });
    // Told, and the server stopped before the card was marked: it is picked up again with a new one.
    await db('tech_notifications').where({ id: first.id }).update({ payload: JSON.stringify(first.payload) });
    await moved(await visit(tech, 'Bravo'), tech);
    await visits.flushBundledPushes({ now: LATER() });
    expect((await told(tech)).map((row) => row.title)).toEqual(["Schedule — Fixture Alpha's visit moved", "Schedule — 2 visits moved, Terry's route"]);
  });

  test("our own test account's visits are told to nobody", async () => {
    const test = jest.spyOn(require('../services/internal-test-customers'), 'isInternalTestCustomerId').mockReturnValue(true);
    await moved(await visit(tech, 'Alpha'), tech);
    await visits.flushBundledPushes({ now: LATER() });
    test.mockRestore();
    await settle();
    expect(await told(tech)).toEqual([]);
    expect(apns.send).not.toHaveBeenCalled();
  });

  test('a text to a technician\'s number from a stranger reaches the admin, words and all', async () => {
    const line = '+19413529161';
    const holder = await db('technicians').where({ twilio_number: line }).first('id');
    const sid = `SM${randomUUID().replace(/-/g, '')}`;
    try {
      if (holder) await db('technicians').where({ id: holder.id }).update({ twilio_number: null });
      await db('technicians').where({ id: tech }).update({ twilio_number: line });
      await require('../services/tech-line').notifyTechLineText({ lineNumber: line, from: '+19415550188', body: 'Is anyone coming today? Call 941-555-0199', messageSid: sid });
      await settle();
    } finally {
      await db('technicians').where({ id: tech }).update({ twilio_number: null });
      if (holder) await db('technicians').where({ id: holder.id }).update({ twilio_number: line });
    }
    expect(await told(tech)).toEqual([expect.objectContaining({ title: "Schedule — text from ***0188 on Terry's number", detail: 'Is anyone coming today? Call ***0199' })]);
    // Opening the conversation marks it read, like any text's alert.
    await require('../services/notification-service').markInboundSmsReadAdmin({ twilioSid: sid, role: 'admin' });
    expect((await told(tech))[0].read_at).toBeTruthy();
    expect(banners(admin)).toHaveLength(1);
    expect(banners(tech)).toEqual([]);
  });

  test('a late stop that could not be saved gives its card back, so the next check writes both again', async () => {
    const access = jest.spyOn(require('../services/intelligence-bar/ib-access'), 'isFullAccessEmail').mockReturnValue(true);
    const cardId = randomUUID();
    const visitId = await visit(admin, 'Alpha');
    await db('tech_notifications').insert({ id: cardId, technician_id: admin, type: 'follow_through_tracking', message: 'Leave now', dedupe_key: `qa:${cardId}` });
    const save = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockRejectedValue(new Error('synthetic'));
    const notice = { technicianId: admin, visitId, stage: 1, promisedWindow: {}, cardId, pushTitle: 'Leave now', pushBody: 'Fixture Pest', customer: 'Fixture Alpha', url: '/admin/dispatch?tab=schedule' };
    await visits.pushTrackingNotice(notice);
    save.mockRestore();
    expect(await cards(admin).where({ id: cardId })).toEqual([]);
    // A stop that could not be rechecked is not told either: he may have arrived.
    await db('tech_notifications').insert({ id: cardId, technician_id: admin, type: 'follow_through_tracking', message: 'Leave now', dedupe_key: `qa:${cardId}` });
    await visits.pushTrackingNotice(notice, { checkCurrent: async () => { throw new Error('synthetic'); } });
    access.mockRestore();
    expect(await cards(admin).where({ id: cardId })).toEqual([]);
    expect(await told(admin)).toEqual([]);
  });

  test('a clock-in the truck moved: one notification, and none when Billing already rang for a big move', async () => {
    const at = parseETDateTime('2019-04-02T09:30');
    const early = parseETDateTime('2019-04-02T08:00');
    const other = await person('technician', 'Riley Field');
    const shadow = (technicianId, minutes) => db('truck_clock_in_shadow').insert({
      technician_id: technicianId, work_date: '2019-04-02', trigger: 'first_arrival', event_at: early, would_clock_in: true, applied_at: at, applied_action: 'moved_earlier',
      applied_detail: JSON.stringify({ clock_in: early.toISOString(), original_clock_in: new Date(early.getTime() + minutes * 60000).toISOString() }),
    });
    await shadow(tech, 10);
    await shadow(other, 45);
    await sendClockNotices(at);
    await db('truck_clock_in_shadow').whereIn('technician_id', [tech, other]).del();
    expect((await told(tech)).map((row) => row.title)).toContain("Schedule — Terry's clock-in is now 8:00 AM");
    expect((await told(other)).map((row) => row.title)).not.toContain("Schedule — Riley's clock-in is now 8:00 AM");
  });

  test('two runs picked up together are two notifications', async () => {
    for (const last of ['Alpha', 'Bravo']) {
      await visits.beginAutoDispatchRun(randomUUID());
      await moved(await visit(tech, last), tech, 'auto_dispatch');
      const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(false);
      await visits.pushAutoDispatchSummary({ runId: null });
      tell.mockRestore();
    }
    await visits.beginAutoDispatchRun(null);
    expect((await told(tech)).map((row) => row.body).sort()).toEqual([expect.stringMatching(/Fixture Alpha/), expect.stringMatching(/Fixture Bravo/)]);
  });

  test("every notification follows its own setting on the alert page, rung or not", async () => {
    await visits.notifyTechVisitChange({ visitId: await visit(tech, 'Alpha', NEXT_WEEK), kind: 'assigned', technicianId: tech });
    await visits.flushBundledPushes({ now: LATER() });
    expect((await told(tech))[0].metadata).toMatchObject({ choiceKey: 'tech_alert_office' });
  });

  test("the shared list: a customer's text rings the admin and no technician, and a technician's own bell is empty", async () => {
    const id = await visit(tech, 'Alpha');
    const { customer_id: customerId } = await db('scheduled_services').where({ id }).first('customer_id');
    const { triggerNotification } = require('../services/notification-triggers');
    const service = require('../services/notification-service');
    const text = () => triggerNotification('sms_reply', { fromName: 'Fixture Alpha', message: 'The gate is open', threadId: customerId, scopeCustomerId: customerId, twilioSid: `SM${randomUUID().replace(/-/g, '')}` });
    const seen = async () => (await service.getAdminNotifications(50, 0, { role: 'technician', technicianId: tech })).filter((row) => row.link?.includes(customerId));
    await text();
    await settle();
    expect([banners(admin).length, banners(tech).length]).toEqual([1, 0]);
    expect(await seen()).toEqual([]);
    process.env.GATE_TECH_ALERTS = 'true';
    expect((await seen()).length).toBeGreaterThan(0);
    await db('notifications').where({ recipient_type: 'admin' }).where('link', 'like', `%${customerId}%`).del();
  });

  test('a notification that was not saved leaves the change waiting for the next minute', async () => {
    await moved(await visit(tech, 'Alpha'), tech);
    const create = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue(null);
    await visits.flushBundledPushes({ now: LATER() });
    create.mockRestore();
    expect(await told(tech)).toEqual([]);
    await visits.flushBundledPushes({ now: LATER() });
    expect(await told(tech)).toHaveLength(1);
  });

  test('not clocked in: the admin hears it once a day, and no text goes out', async () => {
    const day = '2019-04-02';
    await db('technicians').where({ id: tech }).update({ hire_date: '2019-01-01' });
    const id = await visit(tech, 'Alpha', day);
    const at = parseETDateTime(`${day}T09:30`);
    await db('scheduled_services').where({ id }).update({ status: 'on_site', arrived_at: parseETDateTime(`${day}T09:00`) });
    const lost = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue(null);
    await sendClockNotices(at); // not saved: the next run tries again
    await expect(deliverBlockReminder({ id: randomUUID(), technician_id: tech, title: 'Lunch', start_time: '12:00', end_time: '12:30' })).rejects.toThrow('not saved');
    lost.mockRestore();
    await sendClockNotices(new Date(at.getTime() + 5 * 60000));
    await sendClockNotices(new Date(at.getTime() + 10 * 60000));
    await settle();
    expect((await told(tech)).map((row) => row.title)).toEqual(['Schedule — Terry is not clocked in']);
    // Never shown hours later, and closed by itself once the shift starts.
    expect(banners(admin)[0].expiresAt).toBe(new Date(at.getTime() + 65 * 60000).toISOString());
    await db('time_entries').insert({ technician_id: tech, entry_type: 'shift', status: 'completed', clock_in: new Date(at.getTime() + 11 * 60000), clock_out: new Date(at.getTime() + 13 * 60000), source: 'manual' });
    await sendClockNotices(new Date(at.getTime() + 15 * 60000));
    await db('time_entries').where({ technician_id: tech }).del();
    expect((await told(tech)).map((row) => [Boolean(row.done_at), row.resolution])).toEqual([[true, 'The shift started, or the day is over']]);
    expect(banners(tech)).toEqual([]);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test("a technician's route block rings the office; an admin's own block still rings their phone", async () => {
    const block = { id: randomUUID(), date: TOMORROW, start_time: '12:00', end_time: '12:30', title: 'Lunch', notes: '', reminder_at: `${TOMORROW}T16:45:00Z` };
    await deliverBlockReminder({ ...block, technician_id: tech });
    await deliverBlockReminder({ ...block, technician_id: tech }); // a retry: the same alert
    const own = randomUUID();
    await deliverBlockReminder({ ...block, id: own, technician_id: admin });
    await settle();
    await db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'blockId' = ?", [own]).del();
    expect(banners(tech)).toEqual([]);
    expect(await cards(tech)).toEqual([]);
    expect(banners(admin).map((shown) => shown.title).sort()).toEqual(['Lunch at 12:00 PM', 'Schedule — Terry, Lunch at 12:00 PM']);
  });

  test('a route block moved after it alerted alerts the office again', async () => {
    const block = { id: randomUUID(), technician_id: tech, date: TOMORROW, start_time: '12:00', end_time: '12:30', title: 'Lunch', notes: '', reminder_at: `${TOMORROW}T16:45:00Z` };
    await deliverBlockReminder(block);
    await deliverBlockReminder({ ...block, start_time: '13:00', end_time: '13:30', reminder_at: `${TOMORROW}T17:45:00Z` });
    await settle();
    expect(banners(admin).map((shown) => shown.title).sort()).toEqual(['Schedule — Terry, Lunch at 12:00 PM', 'Schedule — Terry, Lunch at 1:00 PM']);
  });

  test.each(Object.keys(require('../services/alert-sounds').TECH_ALERT_SOUNDS))('%s: no banner off, a banner on; only a message from the office always goes out', async (techAlert) => {
    // Kinds that start on the list ring only for who picks Ring.
    await db('notification_preferences').insert({ admin_user_id: tech, trigger_key: techAlert, level: 'ring' });
    await push.sendToAdminUser(tech, { title: 'Fixture', body: '', techAlert });
    expect(banners(tech)).toHaveLength(techAlert === 'tech_office_message' ? 1 : 0);
    process.env.GATE_TECH_ALERTS = 'true';
    jest.clearAllMocks();
    await push.sendToAdminUser(tech, { title: 'Fixture', body: '', techAlert });
    expect(banners(tech)).toHaveLength(1);
    await db('notification_preferences').where({ admin_user_id: tech }).del();
  });

  test('switched back on, the card and the banner are the technician\'s again and the admin gets nothing', async () => {
    process.env.GATE_TECH_ALERTS = 'true';
    await moved(await visit(tech, 'Alpha'), tech);
    await visits.flushBundledPushes({ now: LATER() });
    await settle();
    expect(banners(tech).map((shown) => shown.title)).toEqual(['A visit on your route moved']);
    expect(await hideTurnedOffCards(cards(tech), tech)).toHaveLength(1);
    expect(await told(tech)).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
