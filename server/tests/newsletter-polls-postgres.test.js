/**
 * Waves Newsletter polls against real Postgres:
 * - recordQuizResponse records a poll vote only from an issue that showed
 *   that poll; an issue that showed a poll takes no other quiz's answer; an
 *   issue with no poll keeps the old rule.
 * - The Waves Pest Insider's votes follow the same rule.
 * Real Postgres, because these are the vote's reads and its row update.
 * Runs in CI's DB-gated step or this worktree's private QA database; every
 * test runs in one transaction that is rolled back, so no row stays.
 */
jest.setTimeout(60000);

// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { randomUUID } = require('crypto');

postgres('Waves Newsletter polls (real Postgres)', () => {
  const db = require('../models/db');
  const {
    recordQuizResponse,
    NEWSLETTER_POLL_IDS, PEST_INSIDER_POLL_IDS, RETIRED_PEST_INSIDER_POLL_IDS,
  } = require('../services/newsletter-quiz');
  const { PEST_INSIDER_TYPE } = require('../config/newsletter-types');
  const [P1, P2] = NEWSLETTER_POLL_IDS;
  const [PI1, PI2] = PEST_INSIDER_POLL_IDS;
  let database;
  const HOUR = 60 * 60 * 1000;
  const daysAgo = (days) => new Date(Date.now() - days * 24 * HOUR);
  const newType = () => `poll-test-${randomUUID()}`;
  // The Pest Insider tests read the real type key, so they first move any
  // issue this database already holds under it to a throwaway type. The
  // test's transaction rolls that back with everything else.
  const onlyThisTestsPestInsiderIssues = () => db('newsletter_sends')
    .where({ newsletter_type: PEST_INSIDER_TYPE }).update({ newsletter_type: newType() });

  // Inserts issues and their delivery rows; returns each issue's delivery rows
  // ({ id, engagement_token }) in order. A 'sent' issue gets one delivered row
  // unless it lists its own. textOnly puts the poll in the plain-text part only;
  // upperCase writes its tokens in capitals, which the sender also reads;
  // wrongPart puts each part's token in the other part's form.
  async function insertIssues(type, rows) {
    const inserted = await db('newsletter_sends').insert(rows.map((row) => ({
      subject: 'Synthetic poll issue',
      html_body: `<p>Synthetic</p>${row.poll && !row.textOnly
        ? `{{${row.upperCase ? 'QUIZ' : 'quiz'}${row.wrongPart ? '-text' : ''}:${row.poll}}}` : ''}<p>End</p>`,
      text_body: row.poll
        ? `Synthetic\n{{${row.upperCase ? 'QUIZ' : 'quiz'}${row.wrongPart ? '' : '-text'}:${row.poll}}}` : 'Synthetic',
      auto_share_social: false,
      newsletter_type: row.type || type,
      status: row.status || 'sent',
      sent_at: row.sentAt || null,
      ...(row.createdAt ? { created_at: row.createdAt } : {}),
    }))).returning(['id']);
    const out = [];
    for (const [i, row] of rows.entries()) {
      const listed = row.deliveries || ((row.status || 'sent') === 'sent' ? [{ status: 'sent', sentAt: row.sentAt }] : []);
      const deliveries = listed.map((d) => ({
        send_id: inserted[i].id,
        subscriber_id: d.subscriberId || null,
        email: `poll-test-${randomUUID().slice(0, 8)}@example.invalid`,
        status: d.status,
        sent_at: d.sentAt || null,
        bounced_at: d.bouncedAt || null,
        complained_at: d.complainedAt || null,
        delivered_at: d.deliveredAt || null,
        ...(d.answered ? { quiz_id: d.answered.quizId, quiz_answer: d.answered.answer, quiz_answered_at: d.answered.at } : {}),
      }));
      out.push(deliveries.length
        ? await db('newsletter_send_deliveries').insert(deliveries).returning(['id', 'engagement_token'])
        : []);
    }
    return out;
  }

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname)
      && target.pathname === '/waves_test';
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId)
      && target.pathname === `/waves_qa_${worktreeId}`;
    if (!ci && !ownedQA) throw new Error('Use the isolated CI database or this worktree\'s private QA database');
    // The driver copies every query parameter of a connection string into its
    // settings, so the pool gets the parts checked above, never the URL text.
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: {
        host: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        user: decodeURIComponent(target.username) || undefined,
        password: decodeURIComponent(target.password) || undefined,
        database: target.pathname.slice(1),
      },
      pool: { min: 0, max: 2 },
    });
  });

  beforeEach(async () => { db.connection = await database.transaction(); });
  afterEach(async () => { await db.connection?.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  test('a poll vote counts only from an issue that carried that poll; a poll issue takes no other quiz\'s answer', async () => {
    const TYPE = newType();
    const [sub] = await db('newsletter_subscribers')
      .insert({ email: `poll-test-${randomUUID().slice(0, 8)}@example.invalid`, status: 'active', source: 'public_form' })
      .returning(['id']);
    const earlier = { quizId: 'pest-pressure-v1', answer: 'ants', at: daysAgo(10) };
    const [[withPoll], [withoutPoll]] = await insertIssues(TYPE, [
      { poll: P2, sentAt: daysAgo(3), deliveries: [{ status: 'sent', sentAt: daysAgo(3), subscriberId: sub.id }] },
      { poll: null, sentAt: daysAgo(10), deliveries: [{ status: 'sent', sentAt: daysAgo(10), subscriberId: sub.id, answered: earlier }] },
    ]);
    const answerOf = async (row) => db('newsletter_send_deliveries').where({ id: row.id })
      .first('quiz_id', 'quiz_answer', 'quiz_answered_at');
    const tagsOf = async () => (await db('newsletter_subscribers').where({ id: sub.id }).first('tags')).tags;
    const tagsBefore = await tagsOf();

    // The older issue never showed P2: its token records nothing, and the
    // answer already on that row stays.
    await expect(recordQuizResponse({ token: withoutPoll.engagement_token, quizId: P2, answerKey: 'road-trip' }))
      .resolves.toEqual({ ok: false, reason: 'not-in-issue' });
    expect(await answerOf(withoutPoll)).toEqual({ quiz_id: earlier.quizId, quiz_answer: earlier.answer, quiz_answered_at: earlier.at });

    await expect(recordQuizResponse({ token: withPoll.engagement_token, quizId: P2, answerKey: 'road-trip' }))
      .resolves.toEqual({ ok: true, reason: 'tagged' });
    expect(await answerOf(withPoll)).toEqual(expect.objectContaining({ quiz_id: P2, quiz_answer: 'road-trip' }));

    // A hand-made link with another quiz's answer neither replaces the poll
    // vote nor adds service tags.
    await expect(recordQuizResponse({ token: withPoll.engagement_token, quizId: 'pest-pressure-v1', answerKey: 'ants' }))
      .resolves.toEqual({ ok: false, reason: 'not-in-issue' });
    expect(await answerOf(withPoll)).toEqual(expect.objectContaining({ quiz_id: P2, quiz_answer: 'road-trip' }));
    expect(await tagsOf()).toEqual(tagsBefore);

    // An issue with no poll keeps the old rule: any quiz's answer counts.
    await expect(recordQuizResponse({ token: withoutPoll.engagement_token, quizId: 'pest-pressure-v1', answerKey: 'roaches' }))
      .resolves.toEqual({ ok: true, reason: 'tagged' });
    expect(await answerOf(withoutPoll)).toEqual(expect.objectContaining({ quiz_id: 'pest-pressure-v1', quiz_answer: 'roaches' }));
    expect(await tagsOf()).toEqual(expect.arrayContaining(['pest-interested', 'pest:roaches']));
  });

  test('a Waves Pest Insider vote counts only from the issue that carried its poll', async () => {
    await onlyThisTestsPestInsiderIssues();
    const [sub] = await db('newsletter_subscribers')
      .insert({ email: `poll-test-${randomUUID().slice(0, 8)}@example.invalid`, status: 'active', source: 'public_form' })
      .returning(['id']);
    const toReader = (sentAt) => [{ status: 'sent', sentAt, subscriberId: sub.id }];
    const [[withPoll], [otherPoll]] = await insertIssues(PEST_INSIDER_TYPE, [
      { poll: PI1, sentAt: daysAgo(28), deliveries: toReader(daysAgo(28)) },
      // A Waves Newsletter poll's token in a Pest Insider issue is not a Pest Insider poll.
      { poll: P1, sentAt: daysAgo(14), deliveries: toReader(daysAgo(14)) },
    ]);

    const answerOf = async (row) => db('newsletter_send_deliveries').where({ id: row.id }).first('quiz_id', 'quiz_answer');
    const tagsOf = async () => (await db('newsletter_subscribers').where({ id: sub.id }).first('tags')).tags;
    const tagsBefore = await tagsOf();
    // The issue that never showed PI1 records no PI1 vote.
    await expect(recordQuizResponse({ token: otherPoll.engagement_token, quizId: PI1, answerKey: 'cup-and-card' }))
      .resolves.toEqual({ ok: false, reason: 'not-in-issue' });
    expect(await answerOf(otherPoll)).toEqual({ quiz_id: null, quiz_answer: null });
    await expect(recordQuizResponse({ token: withPoll.engagement_token, quizId: PI1, answerKey: 'cup-and-card' }))
      .resolves.toEqual({ ok: true, reason: 'tagged' });
    expect(await answerOf(withPoll)).toEqual({ quiz_id: PI1, quiz_answer: 'cup-and-card' });
    // A hand-made link with a service quiz's answer neither replaces the vote nor adds a tag.
    await expect(recordQuizResponse({ token: withPoll.engagement_token, quizId: 'pest-pressure-v1', answerKey: 'roaches' }))
      .resolves.toEqual({ ok: false, reason: 'not-in-issue' });
    expect(await answerOf(withPoll)).toEqual({ quiz_id: PI1, quiz_answer: 'cup-and-card' });
    expect(await tagsOf()).toEqual(tagsBefore);
  });

  test('a second confirmed vote from the same email replaces the first: the last vote counts', async () => {
    await onlyThisTestsPestInsiderIssues();
    const [[row]] = await insertIssues(PEST_INSIDER_TYPE, [{ poll: PI2, sentAt: daysAgo(1) }]);
    const answerOf = async () => db('newsletter_send_deliveries').where({ id: row.id }).first('quiz_id', 'quiz_answer');
    await recordQuizResponse({ token: row.engagement_token, quizId: PI2, answerKey: 'ants' });
    expect(await answerOf()).toEqual({ quiz_id: PI2, quiz_answer: 'ants' });
    await recordQuizResponse({ token: row.engagement_token, quizId: PI2, answerKey: 'spiders' });
    expect(await answerOf()).toEqual({ quiz_id: PI2, quiz_answer: 'spiders' });
  });

  test('an old issue with a retired poll is still a poll issue: a late vote counts, no other answer replaces it', async () => {
    await onlyThisTestsPestInsiderIssues();
    const [RETIRED] = RETIRED_PEST_INSIDER_POLL_IDS;
    const [[row]] = await insertIssues(PEST_INSIDER_TYPE, [{ poll: RETIRED, sentAt: daysAgo(3) }]);
    const answerOf = async () => db('newsletter_send_deliveries').where({ id: row.id }).first('quiz_id', 'quiz_answer');
    // A late vote from that email counts.
    await recordQuizResponse({ token: row.engagement_token, quizId: RETIRED, answerKey: 'ants' });
    expect(await answerOf()).toEqual({ quiz_id: RETIRED, quiz_answer: 'ants' });
    // A hand-made link to another quiz, or to a current poll, does not replace it.
    for (const [quizId, answerKey] of [['pest-pressure-v1', 'ants'], [PI1, 'shoe']]) {
      await expect(recordQuizResponse({ token: row.engagement_token, quizId, answerKey }))
        .resolves.toEqual({ ok: false, reason: 'not-in-issue' });
    }
    expect(await answerOf()).toEqual({ quiz_id: RETIRED, quiz_answer: 'ants' });
  });
});
