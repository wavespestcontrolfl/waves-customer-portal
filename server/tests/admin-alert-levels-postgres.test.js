/**
 * Quiet and off admin alerts on real PostgreSQL (owner 2026-12-24, admin-alert-levels.js). DB-gated: skips without
 * DATABASE_URL. Rows are synthetic and removed afterwards; Apple is mocked, so nothing is sent.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ ...jest.requireActual('../services/push-notifications'), sendToAdminUsers: jest.fn(async () => ({ sent: 0 })) }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const NotificationService = require('../services/notification-service');
const { alertLevel } = require('../services/admin-alert-levels');
const { bannersEnded } = require('./helpers/finish-background-work');

describeDb('quiet and off admin alerts', () => {
  const ids = [];
  const admin = randomUUID();
  const raise = async (opts, title = 'QA') => {
    const row = await NotificationService.notifyAdmin('service', title, 'QA', { bell: true, ...opts });
    if (row?.id) ids.push(row.id);
    return row;
  };
  const stored = (id) => db('notifications').where({ id }).first();
  afterAll(async () => {
    await db('notifications').whereIn('id', ids).del();
    await db('notification_preferences').where({ admin_user_id: admin }).del();
    await db('technicians').where({ id: admin }).del();
    await db.destroy();
  });

  test('an off alert writes no row and reads as a silenced alert to its sender', async () => {
    const dedupeKey = `forgotten-money-daily:qa-${randomUUID()}`;
    expect(await raise({ dedupeKey })).toMatchObject({ id: null, suppressed: true });
    expect(await db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])).toEqual([]);
  });

  test('a list alert is open in the bell, already read, and stays read when its text changes', async () => {
    const dedupeKey = `closeout-sweeper:qa-${randomUUID()}`;
    const { id } = await raise({ dedupeKey, refreshOnDedupe: true });
    expect(await stored(id)).toMatchObject({ read_at: expect.any(Date), done_at: null });
    await raise({ dedupeKey, refreshOnDedupe: true }, 'QA changed');
    expect(await stored(id)).toMatchObject({ title: 'QA changed', read_at: expect.any(Date), done_at: null });
  });

  test('an accepted estimate rings with or without a next step; other finished news waits in the list', async () => {
    const next = await raise({ metadata: { doneWhen: 'visit_booked' } });
    const booked = await raise({ metadata: { triggerKey: 'estimate_accepted', doneWhen: 'already_done' } });
    const nothing = await raise({ metadata: { doneWhen: 'already_done' } });
    expect((await stored(next.id)).read_at).toBeNull();
    expect((await stored(booked.id)).read_at).toBeNull();
    expect((await stored(nothing.id)).read_at).toEqual(expect.any(Date));
  });

  test('a job application writes a read row and never reaches a phone', async () => {
    const { triggerNotification } = require('../services/notification-triggers');
    const { sendToAdminUsers } = require('../services/push-notifications');
    const applicationId = randomUUID();
    await bannersEnded(); // the accepted estimate above rings by day, and its banner must not be counted here
    sendToAdminUsers.mockClear();
    await db('technicians').insert({ id: admin, name: 'QA Admin', role: 'admin', active: true });
    const result = await triggerNotification('new_job_application', { applicationId, name: 'QA' });
    const [row] = await db('notifications').where({ link: `/admin/recruiting?application=${applicationId}` });
    ids.push(row.id);
    expect(result.bellWritten).toBe(true);
    expect(row).toMatchObject({ read_at: expect.any(Date), done_at: null });
    // Bell off and phone on in Settings: no row to be quiet about, and still no phone.
    await db('notification_preferences').insert({ admin_user_id: admin, trigger_key: 'new_job_application', bell_enabled: false, push_enabled: true });
    await triggerNotification('new_job_application', { applicationId: randomUUID(), name: 'QA' });
    expect(sendToAdminUsers).not.toHaveBeenCalled();
  });

  test('a job application waits in the list; other alerts keep the policy\'s answer', () => {
    expect(alertLevel({ metadata: { triggerKey: 'new_job_application' } })).toBe('list');
    expect(alertLevel({ metadata: { doneWhen: 'already_done' } })).toBeNull();
    expect(alertLevel({ dedupeKey: 'billing-monthly-unbilled:2026-12-01', bell: true })).toBeNull();
    expect(alertLevel({ metadata: { triggerKey: 'sms_reply' } })).toBeNull();
  });
});
