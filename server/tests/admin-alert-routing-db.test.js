/**
 * Claude's queue routing against live Postgres: a routed row is written
 * Activity-only and stamped for Claude, stays off the bell through refreshes (a refresh never
 * rings it back), `needs-me --who claude` lists it, and the one-time mover stamps only the rows
 * the routing table matches. The routing rules themselves are in admin-alert-routing.test.js.
 * The mover runs inside a rolled-back transaction so it never touches another suite's rows.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('claude queue routing (live Postgres)', () => {
  let db;
  let NotificationService;
  let routing;
  const RUN = `claude-queue-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const key = (name) => `${RUN}:${name}`;
  const get = (id) => db('notifications').where({ id }).first();
  // This run's rows that the bell list would show (named keys only: tests share the run prefix).
  const bellRows = (...names) => NotificationService._private.excludeActivityOnlyFromBell(
    db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ANY(?)", [names.map(key)]));

  beforeAll(() => {
    db = require('../models/db');
    NotificationService = require('../services/notification-service');
    routing = require('../services/admin-alert-routing');
  });
  afterAll(async () => {
    await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [RUN]).del();
    await db.destroy();
  });

  // A canary-shaped fault and a Mac reminder row, written the way their emitters write them.
  const fault = (name, over = {}, body = 'Fixture body.') => NotificationService.notifyAdmin('review', 'Google review sync degraded for Venice', body, {
    link: '/admin/reviews', bell: true, dedupeKey: key(name), metadata: { reason: 'gbp_sync_degraded', cause: 'no_client' }, ...over,
  });
  const macRow = (name, meta = {}, opts = {}) => NotificationService.notifyAdmin('system', 'PR #6407 is live: flip its gate', 'Fixture body.', {
    link: '/admin', bell: true, dedupeKey: key(name), metadata: { opsJob: `${RUN}-job`, opsKind: 'ask', ...meta }, ...opts,
  });

  test('a fault, a Mac fyi, and an explicit Activity Mac ask stay off the bell; a regular Mac ask stays in the main bell', async () => {
    const f = await fault('fault-1');
    const mAsk = await macRow('mac-1');
    const mFyi = await macRow('mac-fyi', { opsKind: 'fyi' });
    const mQuiet = await macRow('mac-quiet', { feed: 'activity' });
    for (const [row, severity, className] of [
      [f, 'broken', 'gbp-sync-degraded'],
      [mFyi, 'fyi', 'ops-job'],
      [mQuiet, 'needs-you', 'ops-job'],
    ]) {
      const stored = await get(row.id);
      expect(stored.metadata).toMatchObject({ feed: 'activity', who: 'claude', severity, claudeQueue: className });
    }
    const storedAsk = await get(mAsk.id);
    expect(storedAsk.metadata).toMatchObject({ who: 'claude', severity: 'needs-you', claudeQueue: 'ops-job' });
    expect(storedAsk.metadata.feed).toBeUndefined();
    expect((await bellRows('fault-1', 'mac-1', 'mac-fyi', 'mac-quiet')).map((r) => r.id)).toEqual([mAsk.id]);
  });

  test('an owner ask stays in the bell', async () => {
    const ask = await macRow('mac-owner-ask', { opsWho: 'person' });
    expect((await get(ask.id)).metadata.feed).toBeUndefined();
    expect((await bellRows('mac-owner-ask')).map((r) => r.id)).toContain(ask.id);
  });

  test('a refresh of a routed row stays off the bell and never un-reads or reopens it', async () => {
    const opts = { refreshOnDedupe: true, ringOnRefresh: () => false };
    const first = await fault('refresh-quiet', opts);
    await db('notifications').where({ id: first.id }).update({ read_at: db.fn.now() });
    const again = await fault('refresh-quiet', { ...opts, metadata: { reason: 'gbp_sync_degraded', cause: 'token_revoked' } }, 'Changed body.');
    expect(again.id).toBe(first.id);
    const stored = await get(first.id);
    expect(stored.metadata).toMatchObject({ cause: 'token_revoked', feed: 'activity', who: 'claude' });
    expect(stored.read_at).not.toBeNull();
    expect(stored.done_at).toBeNull();
  });

  test('a refresh that rings (the default) still leaves a routed row off the bell', async () => {
    const opts = { refreshOnDedupe: true };
    const first = await fault('refresh-ring', opts);
    await db('notifications').where({ id: first.id }).update({ read_at: db.fn.now() });
    const again = await fault('refresh-ring', { ...opts, metadata: { reason: 'gbp_sync_degraded', cause: 'changed' } }, 'Changed body.');
    expect(again).toMatchObject({ id: first.id, refreshed: true, rung: true });
    const stored = await get(first.id);
    expect(stored.metadata.feed).toBe('activity');
    expect(stored.read_at).toBeNull(); // a ringing refresh reopens it in Claude's queue
    expect(await bellRows('refresh-ring')).toHaveLength(0);
  });

  test('a row already in the bell (written before the routing went live) moves off it on a quiet refresh, without a ring', async () => {
    const old = await fault('old-bell-row', { refreshOnDedupe: true, ringOnRefresh: () => false });
    // Put it back the way a pre-routing row looked: no routing fields.
    await db('notifications').where({ id: old.id }).update({
      read_at: db.fn.now(),
      metadata: db.raw("metadata - 'feed' - 'who' - 'severity' - 'claudeQueue'"),
    });
    await fault('old-bell-row', { refreshOnDedupe: true, ringOnRefresh: () => false, metadata: { reason: 'gbp_sync_degraded', cause: 'new cause' } }, 'Changed body.');
    const stored = await get(old.id);
    expect(stored.metadata).toMatchObject({ feed: 'activity', who: 'claude' });
    expect(stored.read_at).not.toBeNull();
  });

  test('Claude to person: a queued reminder refreshed as an owner ask returns to the bell and rings', async () => {
    const opts = { refreshOnDedupe: true };
    const first = await macRow('to-person', { opsKind: 'ask', feed: 'activity' }, opts);
    expect((await get(first.id)).metadata).toMatchObject({ feed: 'activity', who: 'claude', claudeQueue: 'ops-job' });
    await db('notifications').where({ id: first.id }).update({ read_at: db.fn.now() });
    // Same text, only the assignment changed: it must not be swallowed as an identical repeat.
    const again = await macRow('to-person', { opsKind: 'ask', opsWho: 'person' }, opts);
    expect(again).toMatchObject({ id: first.id, refreshed: true, rung: true });
    const stored = await get(first.id);
    for (const gone of ['feed', 'who', 'severity', 'claudeQueue']) expect(stored.metadata).not.toHaveProperty(gone);
    expect(stored.metadata.opsWho).toBe('person');
    expect(stored.read_at).toBeNull();
    expect((await bellRows('to-person')).map((r) => r.id)).toEqual([first.id]);
  });

  test('person to Claude keeps an ops-job ask in the bell, moves an fyi off the bell, and plain-dedupes identical repeats', async () => {
    const opts = { refreshOnDedupe: true };
    const first = await macRow('to-claude', { opsWho: 'person' }, opts);
    expect((await bellRows('to-claude'))).toHaveLength(1);
    const moved = await macRow('to-claude', {}, opts);
    expect(moved).toMatchObject({ id: first.id, refreshed: true });
    expect((await get(first.id)).metadata).toMatchObject({ who: 'claude', severity: 'needs-you', claudeQueue: 'ops-job' });
    expect((await get(first.id)).metadata.feed).toBeUndefined();
    expect((await bellRows('to-claude')).map((r) => r.id)).toEqual([first.id]);
    const repeat = await macRow('to-claude', {}, opts);
    expect(repeat.refreshed).toBeUndefined();
    expect(repeat).toMatchObject({ id: first.id, deduped: true });

    const toFyi = await macRow('to-claude', { opsKind: 'fyi' }, opts);
    expect(toFyi).toMatchObject({ id: first.id, refreshed: true });
    expect((await get(first.id)).metadata).toMatchObject({ feed: 'activity', who: 'claude', severity: 'fyi', claudeQueue: 'ops-job' });
    expect(await bellRows('to-claude')).toHaveLength(0);
  });

  test('a reminder whose opsKind changes with identical text refreshes severity and bell visibility: fyi -> ask enters main bell, ask -> fyi leaves it', async () => {
    const opts = { refreshOnDedupe: true };
    const first = await macRow('sev-up', { opsKind: 'fyi' }, opts);
    expect((await get(first.id)).metadata).toMatchObject({ feed: 'activity', severity: 'fyi', claudeQueue: 'ops-job' });
    expect(await bellRows('sev-up')).toHaveLength(0);
    await db('notifications').where({ id: first.id }).update({ read_at: db.fn.now() });
    const { listNeedsMe } = require('../services/needs-me');
    expect((await listNeedsMe({ who: 'claude', limit: 500 })).items.map((i) => i.id)).not.toContain(first.id);
    // Even with ringOnRefresh: () => false, moving from Activity-only fyi into the main bell rings unread.
    const up = await macRow('sev-up', { opsKind: 'ask' }, { ...opts, ringOnRefresh: () => false });
    expect(up).toMatchObject({ id: first.id, refreshed: true, rung: true });
    const upStored = await get(first.id);
    expect(upStored.metadata).toMatchObject({ severity: 'needs-you', who: 'claude', claudeQueue: 'ops-job' });
    expect(upStored.metadata.feed).toBeUndefined();
    expect(upStored.read_at).toBeNull();
    expect((await bellRows('sev-up')).map((r) => r.id)).toEqual([first.id]);
    expect((await listNeedsMe({ who: 'claude', limit: 500 })).items.find((i) => i.id === first.id)).toMatchObject({ severity: 'needs-you', who: 'claude', activityOnly: false });

    const second = await macRow('sev-down', { opsKind: 'ask' }, opts);
    expect((await bellRows('sev-down')).map((r) => r.id)).toEqual([second.id]);
    const down = await macRow('sev-down', { opsKind: 'fyi' }, opts);
    expect(down).toMatchObject({ id: second.id, refreshed: true });
    expect((await get(second.id)).metadata).toMatchObject({ feed: 'activity', severity: 'fyi', claudeQueue: 'ops-job' });
    expect(await bellRows('sev-down')).toHaveLength(0);
    expect((await listNeedsMe({ who: 'claude', limit: 500 })).items.map((i) => i.id)).not.toContain(second.id);

    // An old Activity-only ops-job ask refreshed without feed:'activity' (identical text) moves into the main bell.
    const unquiet = await macRow('unquiet-ask', { opsKind: 'ask', feed: 'activity' }, opts);
    expect(await bellRows('unquiet-ask')).toHaveLength(0);
    const surfaced = await macRow('unquiet-ask', { opsKind: 'ask' }, opts);
    expect(surfaced).toMatchObject({ id: unquiet.id, refreshed: true, rung: true });
    expect((await get(unquiet.id)).metadata.feed).toBeUndefined();
    expect((await bellRows('unquiet-ask')).map((r) => r.id)).toEqual([unquiet.id]);
  }, 30000);

  test('a feed the emitter set itself is not cleared by a later refresh of a never-routed row', async () => {
    const opts = { refreshOnDedupe: true, ringOnRefresh: () => false };
    const row = await NotificationService.notifyAdmin('system', 'Own feed row', 'Body.', {
      link: '/admin', bell: true, dedupeKey: key('own-feed'), metadata: { feed: 'activity', who: 'person' }, ...opts,
    });
    await NotificationService.notifyAdmin('system', 'Own feed row', 'Changed body.', {
      link: '/admin', bell: true, dedupeKey: key('own-feed'), metadata: { feed: 'activity', who: 'person' }, ...opts,
    });
    expect((await get(row.id)).metadata).toMatchObject({ feed: 'activity', who: 'person' });
  });

  test('needs-me lists the routed rows under who=claude and none under who=person', async () => {
    const f = await fault('needs-me-fault');
    const { listNeedsMe } = require('../services/needs-me');
    const claude = await listNeedsMe({ who: 'claude', limit: 500 });
    expect(claude.items.find((i) => i.id === f.id)).toMatchObject({ who: 'claude', severity: 'broken', activityOnly: true });
    const person = await listNeedsMe({ who: 'person', limit: 500 });
    expect(person.items.find((i) => i.id === f.id)).toBeUndefined();
  }, 30000);

  test('the Activity feed loads routed rows (a needs-you ask and an fyi), and not an ordinary bell row', async () => {
    process.env.GATE_AGENT_ACTIVITY = 'true';
    const { getActivity } = require('../services/agent-activity');
    const ask = await macRow('feed-ask');
    const fyi = await macRow('feed-fyi', { opsKind: 'fyi' });
    const ownerAsk = await macRow('feed-owner-ask', { opsWho: 'person' });
    const plain = await NotificationService.notifyAdmin('system', 'Plain bell row', 'Body.', { link: '/admin', bell: true, dedupeKey: key('feed-plain') });
    try {
      const feed = await getActivity({ windowHours: 24 });
      const ids = feed.items.map((i) => i.notificationId);
      expect(ids).toEqual(expect.arrayContaining([ask.id, fyi.id]));
      expect(ids).not.toContain(plain.id);
      expect(ids).not.toContain(ownerAsk.id);
      expect(feed.items.find((i) => i.notificationId === ask.id)).toMatchObject({ agent: "Claude's queue", status: 'awaiting_review', link: '/admin' });
      expect(feed.items.find((i) => i.notificationId === fyi.id)).toMatchObject({ agent: "Claude's queue", status: 'completed' });
      // An old open routed row still shows, and the focus id finds a done one outside the window.
      await db('notifications').where({ id: ask.id }).update({ created_at: new Date('2026-01-01T00:00:00Z') });
      await db('notifications').where({ id: fyi.id }).update({ created_at: new Date('2026-01-01T00:00:00Z'), done_at: new Date('2026-01-02T00:00:00Z'), done_by: 'ops-bells' });
      const old = await getActivity({ windowHours: 24 });
      expect(old.items.map((i) => i.notificationId)).toContain(ask.id);
      expect(old.items.map((i) => i.notificationId)).not.toContain(fyi.id);
      const focused = await getActivity({ windowHours: 24, focus: fyi.id });
      expect(focused.items.map((i) => i.notificationId)).toContain(fyi.id);
    } finally {
      delete process.env.GATE_AGENT_ACTIVITY;
    }
  });

  describe('the one-time mover', () => {
    const insert = (trx, name, over) => trx('notifications').insert({
      recipient_type: 'admin', category: 'system', title: `Fixture ${name}`, body: 'Fixture body', link: '/admin',
      metadata: JSON.stringify({ dedupeKey: key(name), ...over.metadata }), ...over.row,
    }).returning('*').then(([r]) => r);

    test('stamps matching open rows only; dry run writes nothing; read and done state are left alone', async () => {
      const ROLLBACK = new Error('rollback');
      await expect(db.transaction(async (trx) => {
        const canary = await insert(trx, 'canary', { metadata: { dedupeKey: `sms-draft-canary:${RUN}` }, row: { read_at: new Date('2026-10-20T00:00:00Z') } });
        const mac = await insert(trx, 'mac', { metadata: { opsJob: 'tech-tips', opsKind: 'fyi' } });
        const ownerAsk = await insert(trx, 'owner-ask', { metadata: { opsJob: 'gate-flip', opsKind: 'ask', opsWho: 'person' } });
        const plain = await insert(trx, 'plain', { metadata: {} });
        const sms = await insert(trx, 'sms', { metadata: { opsJob: 'x' }, row: { category: 'inbound_sms' } });
        const digest = await insert(trx, 'digest', { metadata: { opsJob: 'x', kind: 'ACT' }, row: { category: 'ops_digest' } });
        const done = await insert(trx, 'done', { metadata: { opsJob: 'tech-tips' }, row: { done_at: new Date(), done_by: 'ops-bells' } });
        const read = (id) => trx('notifications').where({ id }).first();

        const dry = await routing.rerouteOpenRows(trx);
        expect(dry).toMatchObject({ execute: false, moved: 0 });
        expect(dry.matched).toBeGreaterThanOrEqual(2);
        expect((await read(canary.id)).metadata.feed).toBeUndefined();

        const live = await routing.rerouteOpenRows(trx, { execute: true });
        expect(live.moved).toBe(live.matched);
        expect(live.changedSinceRead).toBe(0);
        const c = await read(canary.id);
        expect(c.metadata).toMatchObject({ feed: 'activity', who: 'claude', severity: 'broken', claudeQueue: 'sms-draft-canary', dedupeKey: `sms-draft-canary:${RUN}` });
        expect(c.read_at).not.toBeNull();
        expect(c.done_at).toBeNull();
        expect((await read(mac.id)).metadata).toMatchObject({ feed: 'activity', who: 'claude', severity: 'fyi', claudeQueue: 'ops-job' });
        for (const untouched of [ownerAsk, plain, sms, digest, done]) {
          expect((await read(untouched.id)).metadata.feed).toBeUndefined();
        }

        // A second run finds nothing of ours left.
        const again = await routing.rerouteOpenRows(trx, { execute: true });
        expect(again.byClass['sms-draft-canary']).toBeUndefined();
        throw ROLLBACK;
      })).rejects.toBe(ROLLBACK);
    });

    test('a row whose metadata changes between the read and the write is not patched, and is counted', async () => {
      // Committed rows and a connection wrapper that lets an emitter refresh land between the mover's read and its write.
      await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [RUN]).del();
      const mk = (name, meta) => db('notifications').insert({
        recipient_type: 'admin', category: 'system', title: `Race ${name}`, body: 'Body.', link: '/admin',
        metadata: JSON.stringify({ dedupeKey: key(name), opsJob: 'race-job', opsKind: 'ask', ...meta }),
      }).returning('*').then(([r]) => r);
      const turned = await mk('race-turned', {});
      const steady = await mk('race-steady', {});
      const racing = Object.assign((table) => db(table), {
        transaction: async (fn) => {
          // The emitter's refresh: the reminder became an owner ask.
          await db('notifications').where({ id: turned.id }).update({ metadata: db.raw("metadata || '{\"opsWho\":\"person\"}'::jsonb") });
          return db.transaction(fn);
        },
      });
      // Scoped to this test's two rows: the run commits, so it must never touch other rows in the database.
      const out = await routing.rerouteOpenRows(racing, { execute: true, onlyIds: [turned.id, steady.id] });
      expect(out.matched).toBe(2);
      expect(out.changedSinceRead).toBe(1);
      expect(out.moved).toBe(1);
      expect((await get(turned.id)).metadata).not.toHaveProperty('claudeQueue');
      expect((await get(turned.id)).metadata.feed).toBeUndefined();
      expect((await get(steady.id)).metadata).toMatchObject({ who: 'claude', severity: 'needs-you', claudeQueue: 'ops-job' });
      expect((await get(steady.id)).metadata.feed).toBeUndefined();
    });
  });
});
