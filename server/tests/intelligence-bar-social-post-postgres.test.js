/**
 * IB post_to_social on the migrated PostgreSQL (owner ruling 2026-12-24): the real publishToAll, its checks and its record.
 * Facebook, Google and the copy judge are stand-ins, everything is rolled back, and nothing is ever posted.
 */
process.env.FACEBOOK_PAGE_ID = 'page-fixture';
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
jest.mock('../services/social-compliance-judge', () => ({ judgeSocialCopy: jest.fn() }));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn() }));
const { judgeSocialCopy } = require('../services/social-compliance-judge');
const gbp = require('../services/google-business');
const linkedin = require('../services/linkedin');
const social = require('../services/social-media');
const { executeSocialPostTool, cardLines } = require('../services/intelligence-bar/social-post-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');

jest.setTimeout(60000);
const ENV = {
  GATE_IB_PLATFORM: 'true', GATE_IB_SOCIAL_POST: 'true', SOCIAL_AUTOMATION_ENABLED: 'true', SOCIAL_FACEBOOK_ENABLED: 'true', SOCIAL_GBP_ENABLED: 'true',
  SOCIAL_LINKEDIN_ENABLED: 'true', SOCIAL_TWITTER_ENABLED: 'true', ZERNIO_API_KEY: 'stub', SOCIAL_DRY_RUN: '', FACEBOOK_ACCESS_TOKEN: 'stub', FACEBOOK_PAGE_ID: 'page-fixture',
};
const owner = { fullAccess: true, isAdmin: true };
const TEXT = 'We are closed on Monday.\nBack on Tuesday.';
const ALL = 'Lakewood Ranch, Parrish, Sarasota, Venice';

(process.env.DATABASE_URL ? describe : describe.skip)('social posts from the bar, on PostgreSQL', () => {
  let conn; let held; let realFetch; let facebook;
  const run = (input, context = owner) => executeSocialPostTool('post_to_social', { text: TEXT, places: ['facebook'], ...input }, context);
  const confirm = (card, input = {}) => run({ ...input, confirmed: true, _verified_social_post_version: card._version }, { ...owner, confirmed: true });
  const words = (card) => cardLines(card).map((line) => line.text).join('\n');
  const rows = () => mockTrx('social_media_posts').where({ source_type: 'manual' }).orderBy('created_at', 'desc');
  const posts = () => facebook.mock.calls.map(([, init]) => JSON.parse(init.body).message);

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    held = Object.keys(ENV).map((key) => [key, process.env[key]]);
    Object.assign(process.env, ENV);
    mockTrx = await conn.transaction();
    await mockTrx('social_media_posts').where({ source_type: 'manual' }).del();
    await mockTrx('system_settings').where({ key: 'social_automation_paused' }).del();
    judgeSocialCopy.mockReset().mockResolvedValue({ ok: true, compliant: true, violations: [] });
    realFetch = global.fetch;
    facebook = jest.fn(async () => new Response(JSON.stringify({ id: 'fb-1' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    global.fetch = facebook;
    jest.replaceProperty(gbp, 'configured', true);
    jest.spyOn(gbp, 'isLocationConfigured').mockResolvedValue(true);
    jest.spyOn(gbp, 'createPost').mockResolvedValue({ name: 'g-1' });
  });
  afterEach(async () => {
    await new Promise((done) => { setTimeout(done, 50); }); // the failure alert reads its rows after the answer
    global.fetch = realFetch;
    jest.restoreAllMocks();
    for (const [key, value] of held) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('the card has the exact words and every page; one tap posts exactly that, once per page', async () => {
    const input = { places: ['google', 'facebook'] };
    const card = await run(input);
    expect(words(card)).toContain(`Post this publicly right now on Facebook, Google (${ALL})`);
    expect(words(card)).toContain(`The post: ${TEXT}`);
    expect(words(card)).toContain('The “Learn more” button on Google (Venice) opens https://www.wavespestcontrol.com/');
    expect(words(card)).toContain('No picture');
    expect(await rows()).toEqual([]);
    expect(facebook).not.toHaveBeenCalled();
    expect(await confirm(card, input)).toEqual({ success: true, posted: ['Facebook', 'Google (Lakewood Ranch)', 'Google (Parrish)', 'Google (Sarasota)', 'Google (Venice)'] });
    expect(posts()).toEqual([TEXT]);
    expect(gbp.createPost.mock.calls.map(([, body]) => [body.summary, body.mediaUrl])).toEqual(Array(4).fill([TEXT, undefined]));
    expect(await rows()).toEqual([expect.objectContaining({ status: 'published', image_url: null, published_content: expect.objectContaining({ facebook: TEXT }) })]);
  });

  test('only the Google profiles that were named', async () => {
    const input = { places: ['google'], google_profiles: ['venice'] };
    const card = await run(input);
    expect(words(card)).toContain('Google (Venice)');
    expect(await confirm(card, input)).toEqual({ success: true, posted: ['Google (Venice)'] });
    expect(gbp.createPost).toHaveBeenCalledTimes(1);
    expect(await run({ places: ['google'], google_profiles: ['nowhere'] })).toMatchObject({ code: 'choose_places' });
  });

  test('a page is asked for, never picked', async () => {
    for (const places of [undefined, [], ['instagram'], ['facebook', 'instagram']]) expect(await run({ places })).toMatchObject({ code: 'choose_places' });
    expect(await run({ text: '  ' })).toMatchObject({ code: 'no_text' });
    expect(await run({ link: 'http://site.example.invalid' })).toMatchObject({ code: 'bad_link' });
  });

  test('a link, its LinkedIn title and an earlier post of it are on the card', async () => {
    jest.replaceProperty(linkedin, 'configured', true);
    jest.spyOn(linkedin, 'getStatus').mockResolvedValue({ connected: true, companyId: '1', orgVerified: true });
    const link = 'https://site.example.invalid/ants';
    expect(await run({ places: ['linkedin'], link })).toMatchObject({ code: 'no_link_title' });
    const input = { places: ['linkedin'], link, link_title: 'Ants in summer' };
    const card = await run(input);
    expect(words(card)).toContain(`With the link ${link}`);
    expect(words(card)).toContain('LinkedIn shows the link as: Ants in summer');
    expect(words(card)).not.toContain('already posted');
    await mockTrx('social_media_posts').insert({ title: 'x', source_type: 'manual', source_url: link, status: 'published', published_at: '2026-12-01T17:00:00Z' });
    expect(words(await run(input))).toContain('This link was already posted on 2026-12-01');
    expect(await run({ ...input, link_title: 'Only $49 a month' })).toMatchObject({ code: 'text_refused' });
  });

  test('what a page or a switch would refuse is said before the card, for every page', async () => {
    expect(await run({ text: 'Now only $49 a month' })).toMatchObject({ code: 'text_refused', error: expect.stringContaining('pricing') });
    expect(await run({ places: ['google', 'facebook'], text: 'word '.repeat(120) })).toMatchObject({ code: 'text_refused', error: expect.stringContaining('Facebook') });
    jest.spyOn(social, 'sanitizeShareContent').mockReturnValueOnce({ refused: false, customContent: null });
    expect(await run()).toMatchObject({ code: 'affiliate_link' });
    process.env.SOCIAL_FACEBOOK_ENABLED = '';
    expect(await run({ places: ['google', 'facebook'] })).toMatchObject({ code: 'not_ready' });
    process.env.SOCIAL_FACEBOOK_ENABLED = 'true';
    gbp.isLocationConfigured.mockImplementation(async (id) => id !== 'venice');
    expect(await run({ places: ['google'] })).toMatchObject({ code: 'not_ready' });
    process.env.SOCIAL_DRY_RUN = 'true';
    expect(await run()).toMatchObject({ code: 'test_mode' });
  });

  test('Google shows the page its button really opens, and a text X would cut is refused', async () => {
    const opened = async (link) => {
      gbp.createPost.mockClear();
      const input = { places: ['google'], google_profiles: ['venice'], link };
      const card = await run(input);
      expect(await confirm(card, input)).toMatchObject({ success: true });
      const [, body] = gbp.createPost.mock.calls[0];
      expect(card._version.buttons).toEqual([body.callToAction.url]);
      expect(words(card)).toContain(`opens ${body.callToAction.url.split('?')[0]}`);
      expect(words(card)).not.toContain('With the link');
      return body.callToAction.url;
    };
    expect(await opened('https://site.example.invalid/ants')).not.toContain('site.example.invalid');
    expect(await opened('https://www.wavespestcontrol.com/blog/ants/')).toContain('/blog/ants/');
    const link = 'https://site.example.invalid/ants';
    const both = await run({ places: ['facebook', 'google', 'x'], link });
    expect(words(both)).toContain(`With the link ${link} on Facebook, X`);
    expect(await run({ places: ['x'], text: '蚁'.repeat(150), link })).toMatchObject({ code: 'text_refused' });
    expect(await run({ places: ['x'], text: '蚁'.repeat(150) })).toMatchObject({ code: 'text_refused' });
    expect(await run({ places: ['x'], text: '蚁'.repeat(100), link })).toMatchObject({ preview: true });
    process.env.ZERNIO_API_KEY = '';
    expect(await run({ places: ['facebook', 'x'] })).toMatchObject({ code: 'not_ready' });
    process.env.ZERNIO_API_KEY = 'stub';
    process.env.SOCIAL_TWITTER_ENABLED = '';
    expect(await run({ places: ['facebook', 'x'] })).toMatchObject({ code: 'not_ready' });
  });

  test('changed words, or a pause after the card, post nothing', async () => {
    const card = await run();
    expect(await confirm(card, { text: 'Other words' })).toMatchObject({ code: 'preview_changed' });
    expect(await confirm(card, { places: ['facebook', 'google'] })).toMatchObject({ code: 'preview_changed' });
    await mockTrx('system_settings').insert({ key: 'social_automation_paused', value: 'true' });
    expect(await confirm(card)).toMatchObject({ code: 'not_ready', preview_changed: true });
    expect(facebook).not.toHaveBeenCalled();
    expect(gbp.createPost).not.toHaveBeenCalled();
  });

  test('each page is reported as it answered, and an error is never called "not posted"', async () => {
    const input = { places: ['facebook', 'google'], google_profiles: ['venice'] };
    const card = await run(input);
    gbp.createPost.mockRejectedValueOnce(new Error('timed out'));
    const some = await confirm(card, input);
    expect(some).toMatchObject({ partial: true, posted: ['Facebook'], unclear: ['Google (Venice)'], note: expect.stringContaining('Look at Google (Venice)') });
    expect(some.success).toBeUndefined();
    const google = { places: ['google'], google_profiles: ['venice'] };
    gbp.createPost.mockRejectedValueOnce(new Error('timed out'));
    expect(await confirm(await run(google), google)).toMatchObject({ outcome_unknown: true });
    judgeSocialCopy.mockResolvedValue({ ok: true, compliant: false, violations: ['a promise'] });
    const judged = await confirm(await run(google), google);
    expect(judged).toMatchObject({ failed: true, not_posted: [expect.stringContaining('a promise')] });
    expect(judged.outcome_unknown).toBeUndefined();
    jest.spyOn(social, 'publishToAll').mockRejectedValueOnce(new Error('gone'));
    expect(await confirm(await run(google), google)).toMatchObject({ outcome_unknown: true });
  });

  test('owner login only, off by default, and never without a card', async () => {
    const action = registry.actions.get('post_to_social');
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
    expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('post_to_social')).toBe(true);
    expect(await run({}, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
    expect(await run({ confirmed: true })).toMatchObject({ code: 'approval_required' });
    delete process.env.GATE_IB_SOCIAL_POST;
    expect(await run()).toMatchObject({ code: 'gate_off' });
    expect(facebook).not.toHaveBeenCalled();
  });
});
