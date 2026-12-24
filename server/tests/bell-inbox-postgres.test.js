/**
 * The bell as an inbox (services/bell-inbox.js) against live Postgres: the People / Money / Visits filters and their counts, Later
 * (hidden, back when due, back on a new ring, Undo), and the "Cleared" line. Other suites write to
 * the same feed at the same time, so it asserts on its own rows only. It refuses any database but a private QA one or CI's.
 */
const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('admin bell inbox (live Postgres)', () => {
  let db;
  let inbox;
  let service;
  const RUN = randomUUID();
  const ME = randomUUID();
  const who = { role: 'admin', technicianId: null, fullAccess: true };

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    inbox = require('../services/bell-inbox');
    service = require('../services/notification-service');
  });
  afterEach(() => db('notifications').whereRaw("metadata->>'inboxRun' = ?", [RUN]).del());
  afterAll(() => db.destroy());

  const put = async ({ metadata = {}, ...row } = {}) => (await db('notifications').insert({
    recipient_type: 'admin', category: 'system', title: 'Inbox fixture', ...row, metadata: JSON.stringify({ inboxRun: RUN, ...metadata }),
  }).returning('*'))[0];
  const get = (id) => db('notifications').where({ id }).first();
  const listed = async (options = {}) => (await service.getAdminNotifications(500, 0, { ...who, ...options })).filter((n) => n.metadata?.inboxRun === RUN);
  const shown = async (id) => (await listed()).find((n) => n.id === id);
  const counts = () => inbox.groupCounts(service._private.openBellRows(who).whereRaw("metadata->>'inboxRun' = ?", [RUN]));
  const unread = () => db('notifications').whereRaw("metadata->>'inboxRun' = ?", [RUN]).whereNull('done_at').whereRaw(inbox.UNREAD_SQL).then((rows) => rows.length);
  const putOff = async (id, now) => inbox.putLater(id, { version: (await shown(id)).version, now });
  // As time passing would: the row's Later is over.
  const due = (id) => db('notifications').where({ id }).update({ metadata: db.raw("jsonb_set(metadata, '{laterUntil}', to_jsonb((now() - interval '1 minute')::text))") });

  test('a filter lists its own areas, falls back to the category, and the counts match what it lists', async () => {
    const text = await put({ category: 'inbound_sms', metadata: { area: 'Comms' } });
    const lead = await put({ category: 'new_lead' });
    const money = await put({ category: 'inbound_sms', metadata: { area: 'Billing' } });
    const estimate = await put({ metadata: { area: 'Estimates' } });
    const visit = await put({ category: 'schedule' });
    const stock = await put({ category: 'schedule', metadata: { area: 'Inventory' } });
    const idsIn = async (group) => (await listed({ group })).map((n) => n.id).sort();
    expect(await idsIn('people')).toEqual([text.id, lead.id].sort());
    expect(await idsIn('money')).toEqual([money.id, estimate.id].sort());
    expect(await idsIn('visits')).toEqual([visit.id]);
    expect(await idsIn('all')).toEqual([text.id, lead.id, money.id, estimate.id, visit.id, stock.id].sort());
    expect(await idsIn('nonsense')).toHaveLength(6);
    expect(await counts()).toEqual({ all: 6, people: 2, money: 2, visits: 1 });
  });

  test('Later hides the row from the list and the counts, and it is back, unread, when the time comes', async () => {
    const row = await put({ metadata: { area: 'Comms' } });
    expect([await unread(), (await counts()).all]).toEqual([1, 1]);
    expect(await putOff(row.id)).toBeInstanceOf(Date);
    expect(await shown(row.id)).toBeUndefined();
    expect([await unread(), (await counts()).all]).toEqual([0, 0]);
    await due(row.id);
    expect((await shown(row.id)).read_at).toBeNull();
    expect([await unread(), (await counts()).all]).toEqual([1, 1]);
    // Opened after that, it is read and stays listed.
    await service.markReadAdmin(row.id);
    expect((await shown(row.id)).read_at).not.toBeNull();
    expect(await unread()).toBe(0);
  });

  test('a new ring brings the row back at once, and opening it then does not hide it again', async () => {
    const row = await put();
    await putOff(row.id);
    // What every writer that rings a standing row again does.
    await db('notifications').where({ id: row.id }).update({ read_at: null });
    expect((await shown(row.id)).read_at).toBeNull();
    await service.markReadAdmin(row.id);
    expect(await shown(row.id)).toBeDefined();
  });

  test('a customer who texts again brings back the alert that was put off', async () => {
    const key = `sms-thread:${randomUUID()}`;
    const ring = (body) => service.notifyAdmin('inbound_sms', 'Text from a fixture', body, { dedupeKey: key, refreshOnDedupe: true, metadata: { inboxRun: RUN, area: 'Comms' } });
    await ring('First');
    const [first] = await listed();
    await putOff(first.id);
    expect(await listed()).toEqual([]);
    await ring('Second');
    expect((await listed()).map((n) => [n.id, n.read_at])).toEqual([[first.id, null]]);
  });

  test('reading the customer\'s thread clears an alert whose Later is over, and never one still put off', async () => {
    const customerId = randomUUID();
    const text = (sid) => put({ category: 'inbound_sms', link: `/admin/communications?thread=${customerId}`, metadata: { payload: { twilioSid: sid } } });
    const over = await text('SM-over');
    const waiting = await text('SM-waiting');
    await putOff(over.id);
    await putOff(waiting.id);
    await due(over.id);
    expect(inbox.isUnread(...Object.values(await db('notifications').where({ id: over.id }).first('read_at', 'metadata')))).toBe(true);
    expect(await service.markInboundSmsReadAdmin({ customerId, role: 'admin' })).toBe(1);
    expect((await shown(over.id)).read_at).not.toBeNull();
    expect(await shown(waiting.id)).toBeUndefined();
  });

  test('a quiet refresh that read the row before Later (or Undo) and writes after keeps both; a ring ends the Later', async () => {
    const row = await put({ metadata: { area: 'Comms', count: 1 } });
    const { quietMetadata, KEEP_DB_HOLD_SQL } = service._private;
    const stale = (await get(row.id)).metadata;
    let refresh;
    // The person's write holds the row; the refresh waits on it with what it read before.
    await db.transaction(async (trx) => {
      await trx('notifications').where({ id: row.id }).forUpdate().first('id');
      refresh = db('notifications').where({ id: row.id }).update({ metadata: quietMetadata(db, { ...stale, count: 2 }) }).then((n) => n);
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      const at = new Date();
      await trx('notifications').where({ id: row.id }).update({ read_at: at, metadata: trx.raw('metadata || ?::jsonb', [JSON.stringify({ laterFrom: at.toISOString(), laterUntil: '2099-01-01T00:00:00.000Z', keptOpenAt: 'K' })]) });
    });
    expect(await refresh).toBe(1);
    expect((await get(row.id)).metadata).toMatchObject({ count: 2, laterUntil: '2099-01-01T00:00:00.000Z', keptOpenAt: 'K' });
    expect(await shown(row.id)).toBeUndefined();
    await db('notifications').where({ id: row.id }).update({ metadata: db.raw(KEEP_DB_HOLD_SQL, [JSON.stringify(stale), true]) });
    const { metadata } = await get(row.id);
    expect(metadata).toMatchObject({ count: 1, keptOpenAt: 'K' });
    expect(metadata).not.toHaveProperty('laterUntil');
  });

  test('Later refuses a row that changed since it was shown and a closed one; Undo returns it now, once', async () => {
    const row = await put();
    const { version } = await shown(row.id);
    await db('notifications').where({ id: row.id }).update({ body: 'New text' });
    expect(await inbox.putLater(row.id, { version })).toBeNull();
    await putOff(row.id);
    expect(await inbox.bringBack(row.id)).toBe(true);
    expect(await shown(row.id)).toMatchObject({ read_at: null, metadata: { inboxRun: RUN } });
    expect((await get(row.id)).metadata).not.toHaveProperty('laterUntil');
    expect(await inbox.bringBack(row.id)).toBe(false);
    const seen = (await shown(row.id)).version;
    await db('notifications').where({ id: row.id }).update({ done_at: new Date() });
    expect(await inbox.putLater(row.id, { version: seen })).toBeNull();
  });

  test.each([
    ['2026-07-01T15:59:00Z', '2026-07-01T17:00:00.000Z'], // 11:59 AM Eastern: 1 PM today
    ['2026-07-01T16:00:00Z', '2026-07-02T12:00:00.000Z'], // noon: 8 AM tomorrow
    ['2026-07-02T03:30:00Z', '2026-07-02T12:00:00.000Z'], // 11:30 PM: 8 AM tomorrow, not the UTC day after
    ['2026-01-15T18:00:00Z', '2026-01-16T13:00:00.000Z'], // winter time
    ['2026-03-07T18:00:00Z', '2026-03-08T12:00:00.000Z'], // the night the clocks change
  ])('Later at %s is %s', (now, until) => {
    expect(inbox.laterTime(new Date(now)).toISOString()).toBe(until);
  });

  describe('the Cleared line', () => {
    const cleared = (patch = {}) => inbox.lastCleared({ technicianId: ME, fullAccess: true, ...patch });
    // An hour ahead, so a close another suite writes meanwhile is never the latest one.
    const ahead = () => new Date(Date.now() + 3600000);
    const closed = (patch) => put({ done_at: ahead(), read_at: new Date(), ...patch });
    const isCleared = async (row, patch) => (await cleared(patch))?.id === row.id;
    const contact = { by: 'alert-relevance', undo: true };

    test('names a close by a person\'s contact, and Undo puts it back unread', async () => {
      const at = ahead();
      const row = await closed({ done_at: at, read_at: at, done_by: 'relevance', resolution: 'Answered by email', metadata: { area: 'Comms', retired: contact } });
      const line = await cleared();
      expect(line).toMatchObject({ id: row.id, resolution: 'Answered by email', metadata: { area: 'Comms' } });
      expect(await service.reopenAdminDone(row.id, { expectedDoneAt: line.done_at_token })).toBe('reopened');
      expect(await shown(row.id)).toMatchObject({ read_at: null, done_at: null, metadata: { keptOpenAt: expect.any(String) } });
      expect((await get(row.id)).metadata).not.toHaveProperty('retired');
      expect(await isCleared(row)).toBe(false);
    });

    test('Undo on an alert that cleared while it was put off brings it back now, not when its Later ends', async () => {
      const row = await put({ metadata: { area: 'Comms' } });
      await putOff(row.id);
      await db('notifications').where({ id: row.id }).update({ done_at: ahead(), done_by: 'relevance', resolution: 'Answered by email', metadata: db.raw('metadata || ?::jsonb', [JSON.stringify({ retired: contact })]) });
      expect(await service.reopenAdminDone(row.id, { expectedDoneAt: (await cleared()).done_at_token })).toBe('reopened');
      expect(await shown(row.id)).toMatchObject({ read_at: null, done_at: null });
      expect((await get(row.id)).metadata).not.toHaveProperty('laterUntil');
    });

    test('names this person\'s own Done, and a missed call somebody returned', async () => {
      const mine = await closed({ done_by: ME });
      expect((await cleared()).id).toBe(mine.id);
      await db('notifications').where({ id: mine.id }).del();
      const call = await closed({ category: 'missed_call', done_by: 'supersede', resolution: inbox.CALLER_REACHED.gotThrough, metadata: { triggerKey: 'customer_missed_call' } });
      expect((await cleared()).id).toBe(call.id);
    });

    test.each([
      ['another person\'s Done', () => ({ done_by: randomUUID() })],
      ['a button\'s own work', () => ({ done_by: ME, resolution: 'Visit canceled' })],
      ['an automatic close that was not contact', () => ({ done_by: 'relevance', resolution: 'A visit was booked', metadata: { retired: { by: 'alert-relevance' } } })],
      ['a missed call closed for a newer event', () => ({ category: 'missed_call', done_by: 'supersede', resolution: 'Called back', metadata: { triggerKey: 'customer_missed_call' } })],
      ['a follow-up promise', () => ({ done_by: ME, metadata: { commitment_ids: ['x'] } })],
      ['a close from more than 10 minutes ago', () => ({ done_by: ME, done_at: new Date(Date.now() - 11 * 60000) })],
    ])('leaves out %s', async (_name, patch) => {
      expect(await isCleared(await closed(patch()))).toBe(false);
    });

    test('an owner-only alert is named only to the owner', async () => {
      const row = await closed({ done_by: ME, metadata: { ownerOnly: true } });
      expect(await isCleared(row, { fullAccess: false })).toBe(false);
      expect(await isCleared(row)).toBe(true);
    });
  });
});
