/**
 * Automatic review replies count from when we first saw a review (owner 2026-12-26). Runs the runner's real SQL on
 * migrated PostgreSQL: the catch-up, the claim, the expiry and the 6 h bell through the real NotificationService.
 * Synthetic rows only, at a location id of their own (REVIEW_AUTO_REPLY_LOCATIONS keeps every query to it).
 */
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

describeOrSkip('late review arrivals on PostgreSQL', () => {
  const H = 3600000;
  const location = `zq${randomUUID().slice(0, 8)}`;
  const saved = { gate: process.env.GATE_REVIEW_AUTO_REPLY, locations: process.env.REVIEW_AUTO_REPLY_LOCATIONS };
  const ago = (h) => new Date(Date.now() - h * H);
  const rollout = ago(24 * 90);
  let db; let Runner; let n = 0;

  const add = async (lateH, seenH, over = {}) => {
    n += 1;
    const [row] = await db('google_reviews').insert({
      google_review_id: `${location}-${n}`, gbp_review_name: `accounts/a/locations/l/reviews/${location}-${n}`, location_id: location,
      reviewer_name: `Sample Reviewer ${n}`, star_rating: 5, review_text: 'Synthetic',
      created_at: ago(seenH), review_created_at: ago(seenH + lateH), ...over,
    }).returning('id');
    return row.id;
  };
  const read = (id) => db('google_reviews').where({ id }).first();
  const bells = (id) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`review-auto-reply:${id}:no_reply_6h`]);
  const clear = async () => {
    await db('notifications').whereRaw("metadata->>'locationId' = ?", [location]).del();
    await db('google_reviews').where({ location_id: location }).del();
  };

  beforeAll(() => {
    process.env.GATE_REVIEW_AUTO_REPLY = 'auto';
    process.env.REVIEW_AUTO_REPLY_LOCATIONS = location;
    db = require('../models/db');
    Runner = require('../services/review-reply/runner');
  });
  beforeEach(async () => {
    await clear();
    await add(1, 24 * 30, { auto_reply_status: 'posted', review_reply: 'Thank you.' }); // the location is not new
  });
  afterAll(async () => {
    if (db) { await clear(); await db.destroy(); }
    for (const [name, value] of [['GATE_REVIEW_AUTO_REPLY', saved.gate], ['REVIEW_AUTO_REPLY_LOCATIONS', saved.locations]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  test('55 h and 169 h late 5-stars are queued and claimed; a late 1-star and one first seen over 48 h ago are not', async () => {
    const [a, b] = [await add(55, 2), await add(169, 2)];
    const [low, old] = [await add(55, 2, { star_rating: 1 }), await add(55, 49)];
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(2);
    expect((await read(low)).auto_reply_status).toBeNull();
    expect((await read(old)).auto_reply_status).toBeNull();
    for (const id of [a, b]) {
      const row = await read(id);
      expect(row.auto_reply_status).toBe('queued');
      expect(row.auto_reply_due_at - row.created_at).toBeLessThan(6 * H);
    }
    await db('google_reviews').whereIn('id', [a, b]).update({ auto_reply_due_at: ago(0.1) });
    expect((await Runner.claimDueRows({})).map((r) => r.id).sort()).toEqual([a, b].sort());
  });

  test('a bulk import queues nothing', async () => {
    for (const lateH of [60, 90, 150, 250, 24 * 300]) await add(lateH, 2);
    expect(await Runner.enqueueMissedReviews({ rollout })).toBe(0);
  });

  test('the queue age expires on first seen, and a row written long ago never survives to a claim', async () => {
    const due = { auto_reply_status: 'queued', auto_reply_due_at: ago(1) };
    const [keep, seenLongAgo, history] = [await add(100, 47, due), await add(1, 49, due), await add(24 * 40, 2, due)];
    expect((await Runner.claimDueRows({})).map((r) => r.id)).toEqual([keep]);
    for (const id of [seenLongAgo, history]) expect(await read(id)).toMatchObject({ auto_reply_status: null, auto_reply_reason: 'queue_expired' });
  });

  test('a review still unanswered 6 h after first seen rings one needs-you bell, however many ticks pass', async () => {
    const stuck = await add(55, 7, { auto_reply_status: 'failed', auto_reply_reason: 'google_failed', auto_reply_due_at: ago(-3) });
    const early = await add(55, 5, { auto_reply_status: 'failed', auto_reply_due_at: ago(-3) });
    for (let tick = 0; tick < 3; tick += 1) await Runner.ringOverdueReplies();
    expect(await bells(stuck)).toHaveLength(1);
    expect((await bells(stuck))[0]).toMatchObject({ title: 'Review reply needs you', recipient_type: 'admin' });
    expect(await bells(early)).toHaveLength(0);
    // The retries stop: the same bell says so, and stays read and closed if a person closed it.
    const closed = new Date();
    await db('notifications').where({ id: (await bells(stuck))[0].id }).update({ read_at: closed, done_at: closed });
    const parked = { title: 'Review reply needs you', body: 'Google did not accept the reply.', reason: 'google_failed', action: true };
    await Runner.__bellForTest(await read(stuck), parked);
    expect(await bells(stuck)).toEqual([expect.objectContaining({ body: parked.body, read_at: closed, done_at: closed })]);
  });
});
