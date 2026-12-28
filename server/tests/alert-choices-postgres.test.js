/**
 * One person's Ring, List and Off picks on real PostgreSQL (owner 2026-12-24, alert-choices.js). DB-gated: skips without
 * DATABASE_URL. Rows are synthetic and removed afterwards; Apple is mocked, so nothing is sent.
 */
// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: jest.fn(async () => ({ sent: true })) }));

const gate = process.env.GATE_ADMIN_BELL_POLICY;
process.env.GATE_ADMIN_BELL_POLICY = 'true'; // read when feature-gates.js loads

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const apns = require('../services/apns');
const NotificationService = require('../services/notification-service');
const { readAlertSettings, saveAlertChoice } = require('../services/alert-choices');
const { triggerNotification } = require('../services/notification-triggers');
const PushService = require('../services/push-notifications');

const OWNER = { role: 'admin', fullAccess: true };
const OFFICE = { role: 'admin', fullAccess: false };
const TECH = { role: 'technician', fullAccess: false };

describeDb('alert choices', () => {
  const [ann, bea, tom] = [randomUUID(), randomUUID(), randomUUID()];
  const people = [ann, bea, tom];
  const made = [];
  const levelIn = async (who, viewer, id) => {
    const { lanes } = await readAlertSettings(who, viewer);
    const rows = lanes.flatMap((lane) => lane.sections).flatMap((s) => [...s.alerts, ...s.groups]);
    return rows.find((row) => row.id === id)?.level;
  };
  const bell = async (who) => NotificationService.getAdminNotifications(200, 0, { role: 'admin', technicianId: who });
  const unread = (who) => NotificationService.getAdminUnreadCount({ role: 'admin', technicianId: who });
  const raise = async (category, metadata = {}) => {
    const row = await NotificationService.notifyAdmin(category, `QA ${randomUUID()}`, 'QA', { bell: true, metadata });
    made.push(row.id);
    return row.id;
  };
  const rang = () => apns.send.mock.calls.map(([token]) => token);

  beforeAll(async () => {
    await db('technicians').insert([{ id: ann, name: 'QA Ann', role: 'admin', active: true }, { id: bea, name: 'QA Bea', role: 'admin', active: true },
      { id: tom, name: 'QA Tom', role: 'technician', active: true }]);
    for (const id of people) {
      const { auth_token_version: version } = await db('technicians').where({ id }).first('auth_token_version');
      await db('push_subscriptions').insert({ admin_user_id: id, active: true, platform: 'ios', device_token: `tok-${id}`, staff_token_version: version,
        subscription_data: JSON.stringify({ staffApp: true }) });
    }
  });
  beforeEach(async () => {
    apns.send.mockClear();
    await db('notification_preferences').whereIn('admin_user_id', people).del();
  });
  afterAll(async () => {
    if (gate === undefined) delete process.env.GATE_ADMIN_BELL_POLICY; else process.env.GATE_ADMIN_BELL_POLICY = gate;
    await db('notifications').whereIn('id', made.filter(Boolean)).del();
    await db('notifications').whereRaw("title LIKE '%QA Buyer%' OR body LIKE '%QA Buyer%'").del();
    await db('tech_notifications').whereIn('technician_id', people).del();
    await db('push_subscriptions').whereIn('admin_user_id', people).del();
    await db('notification_preferences').whereIn('admin_user_id', people).del();
    await db('technicians').whereIn('id', people).del();
    await db.destroy();
  });

  test('one switch turns off every phone alert for one person, keeps the picks and the bell, and turns them back on', async () => {
    const send = () => PushService.sendToAdminUsers([ann, bea], { title: 'QA' });
    await saveAlertChoice(ann, OFFICE, { id: 'sms_reply', level: 'list' });
    expect(await saveAlertChoice(ann, OFFICE, { id: 'all', level: 'off' })).toBe(true);
    await send();
    await PushService.sendToAdmins({ title: 'QA' });
    expect(rang()).not.toContain(`tok-${ann}`);
    expect(rang().filter((token) => token === `tok-${bea}`)).toHaveLength(2);
    const id = await raise('service', { triggerKey: 'relay_reservice_filed' });
    expect((await bell(ann)).some((row) => row.id === id)).toBe(true);
    expect((await readAlertSettings(ann, OFFICE)).on).toBe(false);
    await saveAlertChoice(ann, OFFICE, { id: 'all', level: 'ring' });
    await send();
    expect(rang()).toContain(`tok-${ann}`);
    expect((await readAlertSettings(ann, OFFICE)).on).toBe(true);
    expect(await levelIn(ann, OFFICE, 'sms_reply')).toBe('list');
    expect(await saveAlertChoice(ann, OFFICE, { id: 'all', level: 'list' })).toBe(false);
  });

  test('Off hides an alert from the person who picked it, and only from them', async () => {
    const id = await raise('service', { triggerKey: 'relay_reservice_filed' });
    expect(await saveAlertChoice(ann, OFFICE, { id: 'relay_reservice_filed', level: 'off' })).toBe(true);
    expect((await bell(ann)).some((row) => row.id === id)).toBe(false);
    expect((await bell(bea)).some((row) => row.id === id)).toBe(true);
    await saveAlertChoice(ann, OFFICE, { id: 'relay_reservice_filed', level: 'ring' });
    expect((await bell(ann)).some((row) => row.id === id)).toBe(true);
  });

  test('List keeps it in the bell as read, out of the count, and Mark all read leaves a hidden one new for the others', async () => {
    const id = await raise('missed_call', { triggerKey: 'customer_missed_call' });
    const before = [await unread(ann), await unread(bea)];
    await saveAlertChoice(ann, OFFICE, { id: 'customer_missed_call', level: 'list' });
    expect((await bell(ann)).find((row) => row.id === id).read_at).not.toBeNull();
    expect((await bell(bea)).find((row) => row.id === id).read_at).toBeNull();
    expect(await unread(ann)).toBeLessThan(before[0]);
    expect(await unread(bea)).toBe(before[1]);
    await saveAlertChoice(ann, OFFICE, { id: 'customer_missed_call', level: 'off' });
    await NotificationService.markAllReadAdmin({ role: 'admin', technicianId: ann });
    expect((await db('notifications').where({ id }).first()).read_at).toBeNull();
  });

  test('turning a group off hides even the alerts that always ring, and still writes them for the others', async () => {
    await saveAlertChoice(ann, OFFICE, { id: 'group:billing', level: 'off' });
    const id = await raise('billing');
    expect(id).toBeTruthy();
    expect((await bell(ann)).some((row) => row.id === id)).toBe(false);
    expect((await bell(bea)).some((row) => row.id === id)).toBe(true);
    expect(await levelIn(ann, OFFICE, 'group:billing')).toBe('off');
    await saveAlertChoice(ann, OFFICE, { id: 'group:billing', level: 'main' });
    expect(await db('notification_preferences').where({ admin_user_id: ann })).toEqual([]);
  });

  test('opening a group shows its quiet alerts to that person alone, and rings no alert that has its own switch', async () => {
    expect(await NotificationService.notifyAdmin('newsletter', `QA ${randomUUID()}`, 'QA', {})).toMatchObject({ suppressed: true });
    await saveAlertChoice(ann, OFFICE, { id: 'group:marketing', level: 'all' });
    const row = await NotificationService.notifyAdmin('newsletter', `QA ${randomUUID()}`, 'QA', {});
    made.push(row.id);
    expect((await bell(ann)).some((r) => r.id === row.id)).toBe(true);
    expect((await bell(bea)).some((r) => r.id === row.id)).toBe(false);
    expect((await triggerNotification('newsletter_proof_sent', { title: 'QA' })).policySilenced).toBe(true);
  });

  test('the migration writes down what the shared group switches do today, for every admin', async () => {
    const { _keepSharedGroups: keepSharedGroups } = require('../models/migrations/20261224180000_notification_preference_level');
    const trx = await db.transaction();
    try {
      const flags = { push_enabled: true, sound_enabled: true };
      await trx('notification_preferences').insert([
        { admin_user_id: ann, trigger_key: 'category:billing', bell_enabled: true, ...flags },
        { admin_user_id: bea, trigger_key: 'category:billing', bell_enabled: false, ...flags },
        { admin_user_id: bea, trigger_key: 'card_spend_alert', bell_enabled: true, ...flags, push_enabled: false },
        { admin_user_id: ann, trigger_key: 'category:lead', bell_enabled: false, ...flags },
        { admin_user_id: ann, trigger_key: 'category:payroll', bell_enabled: false, ...flags },
        { admin_user_id: ann, trigger_key: 'category:dispute', bell_enabled: false, ...flags },
        { admin_user_id: bea, trigger_key: 'dispute_opened', bell_enabled: true, ...flags }, // stored by the old page, no pick
        { admin_user_id: ann, trigger_key: 'category:estimate_stuck', bell_enabled: false, ...flags },
        { admin_user_id: bea, trigger_key: 'estimate_stuck', bell_enabled: true, ...flags, level: 'ring' },
      ]);
      await keepSharedGroups(trx);
      await require('../models/migrations/20261224180100_closed_category_closes_its_alert').up(trx);
      const levels = async (who) => Object.fromEntries((await trx('notification_preferences').where({ admin_user_id: who }).whereNotNull('level')).map((r) => [r.trigger_key, r.level]));
      const shared = { 'category:billing': 'all', 'category:payroll': 'off', 'category:dispute': 'off', dispute_opened: 'off', 'category:estimate_stuck': 'off', card_spend_daily_digest: 'ring' };
      expect(await levels(ann)).toEqual({ ...shared, card_spend_alert: 'ring', estimate_stuck: 'off' });
      expect(await levels(bea)).toEqual({ ...shared, card_spend_alert: 'list', estimate_stuck: 'ring' });
      expect(await levels(tom)).toEqual({});
    } finally { await trx.rollback(); }
  });

  test('an alert the policy keeps silent rings for the person who picks Ring, and for nobody else', async () => {
    const buy = () => triggerNotification('estimate_expired', { customerName: 'QA Buyer', estimateId: randomUUID() });
    const quiet = await buy();
    expect(quiet.policySilenced).toBe(true);
    expect(await levelIn(ann, OFFICE, 'estimate_expired')).toBe('off');
    await saveAlertChoice(ann, OFFICE, { id: 'estimate_expired', level: 'ring' });
    const counts = [await unread(ann), await unread(bea)];
    expect((await buy()).bellWritten).toBe(true);
    expect(rang()).toEqual([`tok-${ann}`]);
    expect((await bell(ann)).some((row) => /QA Buyer/.test(`${row.title} ${row.body}`))).toBe(true);
    expect((await bell(bea)).some((row) => /QA Buyer/.test(`${row.title} ${row.body}`))).toBe(false);
    expect([await unread(ann), await unread(bea)]).toEqual([counts[0] + 1, counts[1]]);
  });

  test('a quiet-list alert picked as Ring rings, and is new in the bell', async () => {
    await saveAlertChoice(bea, OFFICE, { id: 'new_job_application', level: 'ring' });
    const applicationId = randomUUID();
    await triggerNotification('new_job_application', { applicationId, name: 'QA' });
    const row = await db('notifications').where({ link: `/admin/recruiting?application=${applicationId}` }).first();
    made.push(row.id);
    expect(row.read_at).toBeNull();
    expect((await bell(bea)).find((r) => r.id === row.id).read_at).toBeNull();
    expect((await bell(ann)).find((r) => r.id === row.id).read_at).not.toBeNull(); // still on the list for everyone else
    expect(rang()).toEqual([`tok-${bea}`]);
  });

  test('switches the old page stored without a touch are no choice', async () => {
    await db('notification_preferences').insert([
      { admin_user_id: ann, trigger_key: 'estimate_expired', push_enabled: true, bell_enabled: true, sound_enabled: true },
      { admin_user_id: ann, trigger_key: 'category:lead', bell_enabled: false },
      { admin_user_id: ann, trigger_key: 'sms_reply', push_enabled: false, bell_enabled: true, sound_enabled: true },
    ]);
    expect(await levelIn(ann, OFFICE, 'estimate_expired')).toBe('off');
    expect(await levelIn(ann, OFFICE, 'group:leads')).toBe('main');
    expect(await levelIn(ann, OFFICE, 'sms_reply')).toBe('list');
  });

  test('"Mark all read" leaves what is on this person\'s list new for everyone else', async () => {
    await saveAlertChoice(ann, OFFICE, { id: 'customer_missed_call', level: 'list' });
    const id = await raise('missed_call', { triggerKey: 'customer_missed_call' });
    const readAt = async () => (await db('notifications').where({ id }).first('read_at')).read_at;
    await NotificationService.markAllReadAdmin({ role: 'admin', technicianId: ann });
    expect(await readAt()).toBeNull();
    await NotificationService.markAllReadAdmin({ role: 'admin', technicianId: bea });
    expect(await readAt()).not.toBeNull();
  });

  test('a switch turned down on the old page also holds in the bell', async () => {
    const id = await raise('sms_reply', { triggerKey: 'sms_reply' });
    const seen = async () => (await bell(ann)).find((row) => row.id === id);
    const before = await unread(ann);
    const [{ id: pref }] = await db('notification_preferences').insert({ admin_user_id: ann, trigger_key: 'sms_reply', push_enabled: false, bell_enabled: true, sound_enabled: true }).returning('id');
    expect(await unread(ann)).toBe(before - 1);
    expect(await seen()).toBeTruthy();
    await db('notification_preferences').where({ id: pref }).update({ bell_enabled: false });
    expect(await seen()).toBeUndefined();
  });

  test('a lead from an email follows its own setting, not the one for every new lead', async () => {
    const lead = async (bannerKind) => {
      const row = await NotificationService.notifyAdmin('new_lead', `QA ${randomUUID()}`, 'QA', { bell: true, ...(bannerKind && { bannerKind }) });
      made.push(row.id);
      return row.id;
    };
    const [email, other] = [await lead('new_lead_email'), await lead()];
    const seen = async () => (await bell(ann)).map((row) => row.id).filter((id) => [email, other].includes(id));
    await saveAlertChoice(ann, OFFICE, { id: 'new_lead_email', level: 'off' });
    expect(await seen()).toEqual([other]);
    await saveAlertChoice(ann, OFFICE, { id: 'new_lead_email', level: 'ring' });
    await saveAlertChoice(ann, OFFICE, { id: 'new_lead', level: 'off' });
    expect(await seen()).toEqual([email]);
  });

  test('a read waits for a save still being written, then shows what it left', async () => {
    const viewer = { role: 'admin' };
    const id = 'customer_missed_call';
    const shown = (settings) => settings.lanes.flatMap((l) => l.sections).flatMap((s) => s.alerts).find((a) => a.id === id).level;
    await saveAlertChoice(ann, viewer, { id, level: 'ring' });
    const slow = await db.transaction();
    let read;
    try {
      await slow.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin_push_prefs:${ann}`]);
      await slow('notification_preferences').where({ admin_user_id: ann, trigger_key: id }).update({ level: 'off', bell_enabled: false, push_enabled: false });
      read = readAlertSettings(ann, viewer);
      expect(await Promise.race([read.then(() => 'answered'), new Promise((r) => { setTimeout(r, 300, 'waiting'); })])).toBe('waiting');
      await slow.commit();
    } finally {
      if (!slow.isCompleted()) await slow.rollback();
    }
    expect(shown(await read)).toBe('off');
  });

  test('a technician sets only its own lane; owner alerts stay with the owner', async () => {
    const { lanes } = await readAlertSettings(tom, TECH);
    expect(lanes.map((lane) => lane.name)).toEqual(['Tech']);
    expect(await saveAlertChoice(tom, TECH, { id: 'payment_failed', level: 'off' })).toBe(false);
    expect(await saveAlertChoice(tom, TECH, { id: 'group:billing', level: 'off' })).toBe(false);
    expect(await levelIn(ann, OFFICE, 'card_spend_alert')).toBeUndefined();
    expect(await saveAlertChoice(ann, OFFICE, { id: 'card_spend_alert', level: 'ring' })).toBe(false);
    expect(await levelIn(ann, OWNER, 'card_spend_alert')).toBe('off');
    expect(await saveAlertChoice(ann, OFFICE, { id: 'estimate_call_today', level: 'list' })).toBe(false);
  });

  test('a clock-out card follows the switch its banner follows: the truck\'s, or the 11 PM close\'s', async () => {
    const { hideTurnedOffCards } = require('../services/alert-choice-scope');
    const card = (message, payload) => ({ technician_id: tom, type: 'tech_auto_clock_out', message, payload: JSON.stringify(payload) });
    await db('tech_notifications').insert([card('truck', { clock_out: new Date().toISOString() }), card('evening', { hours: 9 })]);
    const cards = () => hideTurnedOffCards(db('tech_notifications').where({ technician_id: tom, type: 'tech_auto_clock_out' }), tom).pluck('message');
    await saveAlertChoice(tom, TECH, { id: 'tech_truck_clock', level: 'off' });
    expect(await cards()).toEqual(['evening']);
    await saveAlertChoice(tom, TECH, { id: 'tech_truck_clock', level: 'ring' });
    await saveAlertChoice(tom, TECH, { id: 'tech_evening', level: 'off' });
    expect(await cards()).toEqual(['truck']);
    await db('tech_notifications').where({ technician_id: tom }).del();
  });

  test('a technician who moved a kind to the list gets the card and no banner; Off leaves the card out too', async () => {
    const { hideTurnedOffCards } = require('../services/alert-choice-scope');
    const cards = () => hideTurnedOffCards(db('tech_notifications').where({ technician_id: tom }), tom).pluck('type');
    await db('tech_notifications').insert({ technician_id: tom, type: 'visit_assigned', message: 'QA', payload: '{}' });
    const push = () => PushService.sendToAdminUser(tom, { title: 'QA', techAlert: 'tech_visit_assigned' });
    await push();
    expect(rang()).toEqual([`tok-${tom}`]);
    apns.send.mockClear();
    await saveAlertChoice(tom, TECH, { id: 'tech_visit_assigned', level: 'list' });
    expect(await push()).toMatchObject({ sent: 1 }); // settled: the sender has nothing to retry
    expect(rang()).toEqual([]);
    expect(await cards()).toEqual(['visit_assigned']);
    await saveAlertChoice(tom, TECH, { id: 'tech_visit_assigned', level: 'off' });
    expect(await cards()).toEqual([]);
  });

  test('heat, photos, truck clocks, recaps and changes after tomorrow start on the list, and ring for who picks Ring', async () => {
    for (const kind of ['tech_visit_later', 'tech_weather', 'tech_photos', 'tech_truck_clock', 'tech_recap']) {
      await PushService.sendToAdminUser(tom, { title: 'QA', techAlert: kind });
      expect(await levelIn(tom, TECH, kind)).toBe('list');
    }
    expect(rang()).toEqual([]);
    await saveAlertChoice(tom, TECH, { id: 'tech_weather', level: 'ring' });
    await PushService.sendToAdminUser(tom, { title: 'QA', techAlert: 'tech_weather' });
    expect(rang()).toEqual([`tok-${tom}`]);
  });

  test('a change after tomorrow follows its own switch; one that leaves today or tomorrow does not', async () => {
    const { hideTurnedOffCards } = require('../services/alert-choice-scope');
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const day = (n) => etDateString(addETDays(new Date(), n));
    await db('tech_notifications').where({ technician_id: tom }).del();
    const card = (message, payload) => db('tech_notifications').insert({ technician_id: tom, type: 'visit_rescheduled', message, payload: JSON.stringify(payload) });
    await card('next week', { date: day(8), previous_date: day(7) });
    await card('left today', { date: day(8), previous_date: day(0) });
    await card('to tomorrow', { date: day(1), previous_date: day(7) });
    await saveAlertChoice(tom, TECH, { id: 'tech_visit_later', level: 'off' });
    expect((await hideTurnedOffCards(db('tech_notifications').where({ technician_id: tom }), tom).pluck('message')).sort()).toEqual(['left today', 'to tomorrow']);
  });

  test('a technician hears about heat once a day, whatever the stop; wind is its own', async () => {
    const { sentAdvisoryCategoriesToday } = require('../services/storm-watch')._test;
    const { etDateString, addETDays } = require('../utils/datetime-et');
    await db('tech_notifications').where({ technician_id: tom }).del();
    await db('tech_notifications').insert({ technician_id: tom, type: 'weather_safety_advisory', message: 'QA',
      payload: JSON.stringify({ job_id: randomUUID(), advisories: [{ event: 'Heat Advisory', category: 'heat_advisory' }] }) });
    expect([...await sentAdvisoryCategoriesToday(tom, etDateString(new Date()))]).toEqual(['heat_advisory']);
    expect([...await sentAdvisoryCategoriesToday(tom, etDateString(addETDays(new Date(), 2)))]).toEqual([]);
  });

  test('a happy reply waits on the list; Ring brings it back as new for that person only', async () => {
    const { listedStamp } = require('../services/alert-choice-scope');
    const praise = async () => {
      const row = await NotificationService.notifyAdmin('review_praise_card', `QA ${randomUUID()}`, 'QA', { bell: true, bannerKind: 'review_praise_card',
        metadata: await listedStamp('review_praise_card') });
      made.push(row.id);
      return row;
    };
    expect((await praise()).read_at).not.toBeNull();
    await saveAlertChoice(ann, OFFICE, { id: 'review_praise_card', level: 'ring' });
    const { id, read_at: readAt } = await praise();
    expect(readAt).toBeNull();
    expect((await bell(ann)).find((row) => row.id === id).read_at).toBeNull();
    expect((await bell(bea)).find((row) => row.id === id).read_at).not.toBeNull();
  });
});
