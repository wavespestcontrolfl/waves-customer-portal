/**
 * IB unschedule_social_post on the migrated PostgreSQL (owner "Yes." 2026-12-28): the real Unschedule and the Social page's
 * own Next list. Everything is in one transaction that is rolled back, and nothing is ever posted.
 */
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const scheduler = require('../services/content-scheduler');
const { executeSocialUnscheduleTool, cardLines } = require('../services/intelligence-bar/social-unschedule-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');

jest.setTimeout(60000);
const owner = { fullAccess: true, isAdmin: true };
// 5:05 PM UTC is 12:05 PM in Florida in winter.
const AT = new Date('2039-01-06T17:05:00Z');

(process.env.DATABASE_URL ? describe : describe.skip)('unscheduling a social post from the bar, on PostgreSQL', () => {
  let conn; let heldGate;
  const row = (id) => mockTrx('social_media_posts').where({ id }).first();
  const put = async (extra = {}) => {
    const id = randomUUID();
    await mockTrx('social_media_posts').insert({
      id, title: `fixture-${id.slice(0, 8)}`, source_type: 'series', status: 'scheduled', publish_status: 'pending', scheduled_for: AT,
      platforms_posted: JSON.stringify(['gbp', 'linkedin']), custom_content: JSON.stringify({ gbp: `Sample words ${id.slice(0, 8)}\nMore words` }), ...extra,
    });
    return row(id);
  };
  const run = (input = {}, context = owner) => executeSocialUnscheduleTool('unschedule_social_post', input, context);
  const confirm = (card, input = {}) => run({ ...input, confirmed: true, _verified_social_unschedule_version: card._version }, { ...owner, confirmed: true });
  const words = (card) => cardLines(card).map((line) => line.text).join('\n');

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    heldGate = process.env.GATE_IB_PLATFORM;
    process.env.GATE_IB_PLATFORM = 'true';
    mockTrx = await conn.transaction();
    await mockTrx('social_media_posts').update({ scheduled_for: null });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (heldGate === undefined) delete process.env.GATE_IB_PLATFORM; else process.env.GATE_IB_PLATFORM = heldGate;
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('the card names the post, its time and sites; one tap takes only that post off', async () => {
    const [post, other] = [await put(), await put()];
    const input = { post: post.title.toUpperCase() };
    const card = await run(input);
    expect(words(card)).toMatch(/^Stop this post, scheduled for .*Jan(uary)? 6.* at 12:05\s?PM on Google, LinkedIn\. It does not go out/);
    expect(words(card)).toContain(`The post: Sample words ${post.id.slice(0, 8)}`);
    expect(words(card)).toContain(`Its name: ${post.title}`);
    expect(words(card)).toContain('make it again');
    expect(card.row).toBeUndefined();
    expect(await row(post.id)).toEqual(post);
    expect(await confirm(card, input)).toMatchObject({ success: true });
    expect(await row(post.id)).toMatchObject({ status: 'draft', publish_status: null, scheduled_for: null, custom_content: post.custom_content });
    expect(await row(other.id)).toEqual(other);
    expect(await confirm(card, input)).toMatchObject({ code: 'choose_post', preview_changed: true });
  });

  test('a post is asked for, never picked', async () => {
    expect(await run()).toMatchObject({ code: 'none_scheduled' });
    const [one, two] = [await put({ title: 'fixture-twin' }), await put({ title: 'fixture-twin' })];
    const asked = await run({ post: 'twin' });
    expect(asked).toMatchObject({ code: 'choose_post', posts: expect.arrayContaining([expect.objectContaining({ post_id: one.id, sites: 'Google, LinkedIn' }), expect.objectContaining({ post_id: two.id })]) });
    expect(await run({ post: 'no such words' })).toMatchObject({ code: 'choose_post' });
    const input = { post_id: two.id };
    expect(await confirm(await run(input), input)).toMatchObject({ success: true });
    expect([(await row(one.id)).status, (await row(two.id)).status]).toEqual(['scheduled', 'draft']);
  });

  test('a post found by its first line; new words, a new time or new sites need a fresh card', async () => {
    const post = await put();
    const input = { post: `sample words ${post.id.slice(0, 8)}` };
    for (const change of [{ scheduled_for: new Date('2039-01-13T17:05:00Z') }, { platforms_posted: JSON.stringify(['gbp']) }, { title: 'fixture-renamed' }]) {
      const card = await run(input);
      await mockTrx('social_media_posts').where({ id: post.id }).update(change);
      expect(await confirm(card, input)).toMatchObject({ code: 'preview_changed' });
      expect((await row(post.id)).status).toBe('scheduled');
    }
  });

  test('a post that is going out is never called stopped', async () => {
    const post = await put();
    const card = await run();
    const real = scheduler.unscheduleSocialPost;
    const step = jest.spyOn(scheduler, 'unscheduleSocialPost').mockImplementationOnce(async (social) => {
      await mockTrx('social_media_posts').where({ id: post.id }).update({ publish_status: 'publishing' });
      return real(social);
    });
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'already_posting' });
    expect((await row(post.id)).publish_status).toBe('publishing');
    expect(await run()).toMatchObject({ code: 'already_posting' });
    await mockTrx('social_media_posts').where({ id: post.id }).update({ publish_status: 'pending' });
    step.mockRejectedValueOnce(new Error('connection lost'));
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
  });

  test('owner login only, platform path only, and never without a card', async () => {
    await put();
    const action = registry.actions.get('unschedule_social_post');
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('unschedule_social_post')).toBe(true);
    expect(await run({}, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
    expect(await run({ confirmed: true })).toMatchObject({ code: 'approval_required' });
    process.env.GATE_IB_PLATFORM = '';
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(false);
  });
});
