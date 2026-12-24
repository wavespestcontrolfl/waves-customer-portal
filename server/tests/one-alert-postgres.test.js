/**
 * One alert per lead and per promise (lead-one-alert.js, promise-own-alert.js) against live Postgres. Every statement of
 * a test runs in one transaction that is rolled back after it. Synthetic names only.
 */
const { randomUUID } = require('node:crypto');

let mockTrx = null;
jest.mock('../models/db', () => {
  const actual = jest.requireActual('../models/db');
  const live = () => mockTrx || actual;
  return new Proxy(() => {}, {
    apply: (_target, _self, args) => live()(...args),
    get: (_target, prop) => {
      if (prop === 'real') return actual;
      const value = live()[prop];
      return typeof value === 'function' ? value.bind(live()) : value;
    },
  });
});
const mockPushed = [];
jest.mock('../services/notification-triggers', () => ({
  triggerNotification: jest.fn(async (_key, payload, opts) => { mockPushed.push({ id: payload.alertRowId, prefix: payload.reminderPrefix, go: await opts.beforePush() }); }),
}));

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

maybeDescribe('one alert (live Postgres)', () => {
  const NOW = new Date('2026-11-05T15:00:00-05:00');
  const minsAgo = (m) => new Date(NOW.getTime() - m * 60000);
  let db; let leads; let promises;

  beforeAll(() => {
    db = require('../models/db');
    leads = require('../services/lead-one-alert');
    promises = require('../services/promise-own-alert');
  });
  beforeEach(async () => { mockPushed.length = 0; mockTrx = await db.real.transaction(); });
  afterEach(async () => { await mockTrx.rollback(); mockTrx = null; });
  afterAll(async () => { await db.real.destroy(); });

  const bell = async (category, metadata, at, extra = {}) => (await db('notifications').insert({
    recipient_type: 'admin', category, title: 'Sample alert', body: 'Sample', created_at: at, metadata: JSON.stringify(metadata), ...extra,
  }).returning('*'))[0];
  const intake = (leadId, at, more = {}) => bell('new_lead', { triggerKey: 'new_lead', payload: { leadId, ...more } }, at);
  const held = (leadId, at) => bell('lead', { dedupeKey: `lead-agent-hold:${leadId}`, leadId, doneWhen: 'lead_contacted' }, at);
  const row = (id) => db('notifications').where({ id }).first();
  const isOpen = async (r) => (await row(r.id)).done_at === null;

  test('the newest alert about a lead stays; the older one is done and says why', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const [first, second, otherLead] = [await intake(a, minsAgo(30)), await held(a, minsAgo(29)), await intake(b, minsAgo(28))];
    await leads.foldLeadAlerts({ now: NOW });
    expect(await row(first.id)).toMatchObject({ done_by: 'lead-one-alert', resolution: 'Replaced by a newer alert about this lead' });
    expect((await row(first.id)).metadata.foldedInto).toBe(second.id);
    expect(await isOpen(second)).toBe(true);
    expect(await isOpen(otherLead)).toBe(true);
    // Reopened by a person: it stays open.
    await db('notifications').where({ id: first.id }).update({ done_at: null, done_by: null, resolution: null });
    await leads.foldLeadAlerts({ now: NOW });
    expect(await isOpen(first)).toBe(true);
  });

  test('a call-back at a set time, a promised quote and a draft to review are never folded away', async () => {
    const lead = randomUUID();
    const kept = [
      await bell('lead', { dedupeKey: 'lead-callback-reminder:1', leadId: lead, doneWhen: 'lead_contacted' }, minsAgo(50)),
      await bell('lead', { quote_promised: true, callSid: 'CA-sample', leadId: lead }, minsAgo(49)),
      await intake(lead, minsAgo(48), { draftEstimateId: randomUUID() }),
    ];
    const old = await held(lead, minsAgo(47));
    const newest = await intake(lead, minsAgo(5));
    await leads.foldLeadAlerts({ now: NOW });
    expect(await Promise.all([...kept, newest].map(isOpen))).toEqual([true, true, true, true]);
    expect(await isOpen(old)).toBe(false);
  });

  test('an alert somebody turned off never replaces one they still see, and does not count as the lead\'s own', async () => {
    const lead = randomUUID();
    const [admin] = await db('technicians').insert({ name: 'Synthetic Admin', role: 'admin', active: true }).returning('id');
    const seen = await held(lead, minsAgo(30));
    await intake(lead, minsAgo(5));
    await db('notification_preferences').insert({ admin_user_id: admin.id, trigger_key: 'new_lead', push_enabled: false, bell_enabled: false, level: 'off' });
    await leads.foldLeadAlerts({ now: NOW });
    expect(await isOpen(seen)).toBe(true);
    expect((await leads.leadsWithOwnAlert(db, NOW)).has(lead)).toBe(true);
    await db('notifications').where({ id: seen.id }).update({ done_at: NOW });
    expect((await leads.leadsWithOwnAlert(db, NOW)).has(lead)).toBe(false);
  });

  test('a promised quote with its own open alert is pushed again there once a day, and marked unread', async () => {
    const sid = `CA${randomUUID().replace(/-/g, '')}`;
    const [call] = await db('call_log').insert({ twilio_call_sid: sid, direction: 'inbound', status: 'completed', from_phone: '+15555550101', to_phone: '+15555550102' }).returning('id');
    const quote = { id: randomUUID(), kind: 'send_estimate', call_log_id: call.id };
    const callback = { id: randomUUID(), kind: 'callback', call_log_id: call.id };
    const own = await bell('lead', { quote_promised: true, callSid: sid }, minsAgo(90), { read_at: minsAgo(80) });
    const remind = async (now) => { const found = await promises.ownAlertsFor([quote, callback]); await promises.remindOwnAlerts(found, { now }); await new Promise((r) => setTimeout(r, 50)); return found; };
    const found = await remind(NOW);
    // The callback made on the same call is another promise: the list still has it.
    expect([...found.keys()]).toEqual([quote.id]);
    expect((await row(own.id)).read_at).toBeNull();
    await remind(new Date(NOW.getTime() + 3600000));
    expect(mockPushed).toEqual([{ id: own.id, prefix: 'Reminder: this promise is still owed.', go: true }]);
    await remind(new Date(NOW.getTime() + 24 * 3600000));
    expect(mockPushed).toHaveLength(2);
    // Marked done with the quote still owed: the lists take the promise over.
    await db('notifications').where({ id: own.id }).update({ done_at: NOW });
    expect((await promises.ownAlertsFor([quote])).size).toBe(0);
  });
});
