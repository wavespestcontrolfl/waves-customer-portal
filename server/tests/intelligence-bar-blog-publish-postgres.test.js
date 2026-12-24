/**
 * IB open_blog_preview and publish_blog_post on the migrated PostgreSQL (owner ruling 2026-12-24): the real lease and the
 * real go-live step. GitHub is a stand-in, everything is in one transaction that is rolled back, and nothing is published.
 */
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockTrx;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _this, args) => mockTrx(...args),
  get: (_target, key) => mockTrx[key],
}));
const gh = require('../services/content-astro/github-client');
const publisher = require('../services/content-astro/astro-publisher');
const social = require('../services/social-media');
const { executeBlogPublishTool, cardLines } = require('../services/intelligence-bar/blog-publish-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');

jest.setTimeout(60000);
// GITHUB_TOKEN: a stand-in on every machine, so nothing here can reach the real website repo.
const ENV = { GITHUB_TOKEN: 'stub', GATE_IB_PLATFORM: 'true', GATE_IB_BLOG_PUBLISH: 'true', ASTRO_REQUIRE_CODEX_REVIEW: 'false', ASTRO_REQUIRE_BRAND_ISOLATION: 'false' };
const HEAD = 'a'.repeat(40);
const owner = { fullAccess: true, isAdmin: true };

(process.env.DATABASE_URL ? describe : describe.skip)('blog publishing from the bar, on PostgreSQL', () => {
  let conn; let held; let pr; let realFetch;
  const put = async (extra = {}) => {
    const id = randomUUID();
    await mockTrx('blog_posts').insert({ id, title: `Synthetic ants ${id.slice(0, 8)}`, slug: `synthetic-${id}`, content: 'Three short words', status: 'draft', ...extra });
    return row(id);
  };
  // An update to a post that is already live: its topic was settled when it first went live.
  const withPreview = (extra = {}) => put({ astro_status: 'pr_open', astro_pr_number: 71, astro_branch_name: 'content/fixture', astro_preview_url: 'https://preview.example.invalid', astro_live_url: 'https://site.example.invalid/ants', ...extra });
  const row = (id) => mockTrx('blog_posts').where({ id }).first();
  const run = (tool, post, context = owner) => executeBlogPublishTool(tool, { post: post.title || post }, context);
  const confirm = (tool, post, card) => executeBlogPublishTool(tool, { post: post.title, confirmed: true, _verified_blog_publish_version: card._version }, { ...owner, confirmed: true });
  const words = (card) => cardLines(card).map((line) => line.text).join('\n');

  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    held = Object.keys(ENV).map((key) => [key, process.env[key]]);
    Object.assign(process.env, ENV);
    realFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error('no network in this suite'));
    mockTrx = await conn.transaction();
    pr = { number: 71, state: 'open', merged: false, head: { sha: HEAD, ref: 'content/fixture' } };
    jest.spyOn(gh, 'getPr').mockImplementation(async () => pr);
    jest.spyOn(gh, 'getFile').mockResolvedValue({ content: '---\ndomains:\n  - wavespestcontrol.com\n---\nText' });
    jest.spyOn(gh, 'mergePr').mockImplementation(async () => { pr = { ...pr, state: 'closed', merged: true }; return { sha: 'b'.repeat(40) }; });
    jest.spyOn(publisher, 'publishAstro').mockImplementation(async (id) => {
      await mockTrx('blog_posts').where({ id }).update({ astro_status: 'pr_open', astro_pr_number: 71 });
      return { pr_number: 71, preview_url: 'https://preview.example.invalid' };
    });
  });
  afterEach(async () => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    for (const [key, value] of held) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await mockTrx.rollback();
  });
  afterAll(() => conn?.destroy());

  test('the first card opens the preview through the screen’s own lease, and nothing goes live', async () => {
    const post = await put();
    const card = await run('open_blog_preview', post);
    expect(words(card)).toContain(`Open the website preview of “${post.title}”. Nothing goes live`);
    expect(words(card)).toContain('3 words');
    expect(words(card)).toContain('no main picture, so one is made with AI');
    expect(words(card)).not.toContain('stays as it is');
    expect(await row(post.id)).toEqual(post);
    expect(publisher.publishAstro).not.toHaveBeenCalled();
    expect(await confirm('open_blog_preview', post, card)).toMatchObject({ success: true, preview_url: 'https://preview.example.invalid', note: expect.stringContaining('Nothing is live') });
    expect(publisher.publishAstro).toHaveBeenCalledWith(post.id, { humanApproved: true });
    expect(await row(post.id)).toMatchObject({ astro_status: 'pr_open', publish_claimed_at: null });
    expect(gh.mergePr).not.toHaveBeenCalled();
    // The same card again, and a new ask, open no second preview.
    expect(await confirm('open_blog_preview', post, card)).toMatchObject({ code: 'preview_open', preview_changed: true });
    expect(publisher.publishAstro).toHaveBeenCalledTimes(1);
  });

  test('an update to a live post says the live page stays', async () => {
    const post = await put({ astro_status: 'live', featured_image_url: 'https://site.example.invalid/hero.webp' });
    const card = await run('open_blog_preview', post);
    expect(words(card)).toContain('an update to');
    expect(words(card)).toContain('The page that is live now stays as it is');
    expect(words(card)).not.toContain('made with AI');
  });

  test('a post another run is publishing is left to it', async () => {
    const post = await put({ publish_claimed_at: new Date() });
    const card = await run('open_blog_preview', post);
    expect(await confirm('open_blog_preview', post, card)).toMatchObject({ failed: true, code: 'refused', error: expect.stringContaining('already being published') });
    expect(publisher.publishAstro).not.toHaveBeenCalled();
  });

  test('a save that lands between the check and the lease stops it before anything is made', async () => {
    const post = await put();
    const card = await run('open_blog_preview', post);
    const route = require('../routes/admin-content-v2');
    const { openBlogPreview } = route;
    jest.spyOn(route, 'openBlogPreview').mockImplementation(async (...args) => {
      await mockTrx('blog_posts').where({ id: post.id }).update({ content: 'Saved just now' });
      return openBlogPreview(...args);
    });
    expect(await confirm('open_blog_preview', post, card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    expect(publisher.publishAstro).not.toHaveBeenCalled();
    expect(await row(post.id)).toMatchObject({ content: 'Saved just now', publish_claimed_at: null });
  });

  test('a preview the content checks refuse says why; any other failure does not read out its insides', async () => {
    const post = await put();
    const card = await run('open_blog_preview', post);
    publisher.publishAstro.mockRejectedValueOnce(Object.assign(new Error('the text needs a source'), { code: 'BLOG_GUARDRAILS_FAILED' }));
    expect(await confirm('open_blog_preview', post, card)).toMatchObject({ failed: true, code: 'BLOG_GUARDRAILS_FAILED', error: expect.stringContaining('the text needs a source') });
    publisher.publishAstro.mockRejectedValueOnce(new Error('GitHub POST https://internal → 500'));
    const failed = await confirm('open_blog_preview', post, card);
    expect(failed).toMatchObject({ failed: true, code: 'preview_failed', error: expect.stringContaining('nothing went live') });
    expect(failed.error).not.toContain('GitHub');
  });

  test('the second card puts exactly that preview live', async () => {
    const post = await withPreview();
    const card = await run('publish_blog_post', post);
    expect(words(card)).toContain(`Put “${post.title}” live on the public website`);
    expect(words(card)).toContain('The preview: https://preview.example.invalid');
    expect(words(card)).toContain('Edits saved after the preview was opened are not in it');
    expect(await row(post.id)).toEqual(post);
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ success: true, note: expect.stringContaining('building the page now') });
    expect(gh.mergePr).toHaveBeenCalledWith(71, expect.objectContaining({ sha: HEAD }));
    expect(await row(post.id)).toMatchObject({ astro_status: 'merged', status: 'published' });
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ code: 'already_approved' });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
  });

  test('the share to social is on the card only when it will happen', async () => {
    const flags = (on) => { jest.spyOn(social.SOCIAL_FLAGS, 'automationEnabled', 'get').mockReturnValue(on); jest.spyOn(social.SOCIAL_FLAGS, 'rssAutopublish', 'get').mockReturnValue(on); };
    const paused = jest.spyOn(social, 'isPausedByAdmin').mockResolvedValue(false);
    const post = await withPreview();
    const said = async (which = post) => words(await run('publish_blog_post', which)).includes('shares it on your social pages by itself');
    flags(true);
    expect(await said()).toBe(true);
    expect(await said(await withPreview({ auto_share_social: false }))).toBe(false);
    expect(await said(await withPreview({ shared_to_social: true }))).toBe(false);
    paused.mockResolvedValue(true);
    expect(await said()).toBe(false);
    paused.mockResolvedValue(false);
    flags(false);
    expect(await said()).toBe(false);
  });

  test('a preview or a post that changed after the card stays where it is', async () => {
    const post = await withPreview();
    const card = await run('publish_blog_post', post);
    pr = { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } };
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ code: 'preview_changed' });
    // The same drift between the check and the step: the step's own pin holds.
    pr = { ...pr, head: { ...pr.head, sha: HEAD } };
    gh.getPr.mockImplementationOnce(async () => pr).mockImplementation(async () => ({ ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } }));
    expect((await confirm('publish_blog_post', post, card)).success).toBeUndefined();
    const draft = await put();
    const first = await run('open_blog_preview', draft);
    await mockTrx('blog_posts').where({ id: draft.id }).update({ content: 'Other text' });
    expect(await confirm('open_blog_preview', draft, first)).toMatchObject({ code: 'preview_changed' });
    // The background check stamps the preview link and nothing else: the card still stands.
    gh.getPr.mockImplementation(async () => pr);
    await mockTrx('blog_posts').where({ id: post.id }).update({ updated_at: new Date(), astro_publish_error: null });
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ success: true });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
    expect(publisher.publishAstro).not.toHaveBeenCalled();
  });

  test('what happened after an error is asked, not guessed', async () => {
    const post = await withPreview();
    const card = await run('publish_blog_post', post);
    const fail = (err, after) => gh.mergePr.mockImplementationOnce(async () => { after?.(); throw err; });
    fail(Object.assign(new Error('x'), { status: 409 }));
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ failed: true, error: expect.stringContaining('It did not go live') });
    process.env.ASTRO_REQUIRE_CODEX_REVIEW = 'true';
    jest.spyOn(gh, 'listIssueComments').mockResolvedValue([]);
    jest.spyOn(gh, 'listPrReviews').mockResolvedValue([]);
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ failed: true, code: 'CODEX_REVIEW_REQUIRED', error: expect.stringContaining('automatic review') });
    process.env.ASTRO_REQUIRE_CODEX_REVIEW = 'false';
    fail(new Error('socket hang up'));
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ outcome_unknown: true });
    fail(Object.assign(new Error('x'), { status: 409 }), () => gh.getPr.mockRejectedValue(new Error('down')));
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ outcome_unknown: true });
    gh.getPr.mockImplementation(async () => pr);
    fail(new Error('socket hang up'), () => { pr = { ...pr, merged: true, state: 'closed' }; });
    expect(await confirm('publish_blog_post', post, card)).toMatchObject({ success: true, note: expect.stringContaining('The website took it') });
  });

  test('a post is asked for, never picked, and a state without a step says so', async () => {
    const tag = randomUUID().slice(0, 8);
    const [one, two] = [await put({ title: `Roaches ${tag}` }), await put({ title: `Roaches ${tag} in summer` })];
    expect(await run('open_blog_preview', tag)).toMatchObject({ code: 'choose_post', posts: expect.arrayContaining([expect.objectContaining({ title: one.title }), expect.objectContaining({ title: two.title })]) });
    expect(await run('open_blog_preview', one.title.toUpperCase())).toMatchObject({ preview: true, title: one.title });
    expect(await run('open_blog_preview', `${tag}%summer`)).toMatchObject({ code: 'post_not_found' });
    expect(await run('open_blog_preview', '  ')).toMatchObject({ code: 'choose_post' });
    expect(await run('open_blog_preview', await put({ content: ' ' }))).toMatchObject({ code: 'no_text' });
    expect(await run('open_blog_preview', await put({ astro_status: 'unpublish_pending', astro_pr_number: 72 }))).toMatchObject({ code: 'removal_pending' });
    // Going live never finishes a removal, and never guesses at a post without an open preview.
    const states = { unpublish_pending: 'removal_pending', live: 'already_live', merged: 'already_approved', build_failed: 'preview_failed', draft: 'no_preview' };
    for (const [astro_status, code] of Object.entries(states)) expect(await run('publish_blog_post', await put({ astro_status, astro_pr_number: 71 }))).toMatchObject({ code });
    pr = { ...pr, state: 'closed' };
    expect(await run('publish_blog_post', await withPreview())).toMatchObject({ code: 'preview_closed' });
    expect(gh.mergePr).not.toHaveBeenCalled();
  });

  test('owner login only, off by default, and never without a card', async () => {
    const post = await put();
    for (const tool of ['open_blog_preview', 'publish_blog_post']) {
      expect(await run(tool, post, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
      expect(await executeBlogPublishTool(tool, { post: post.title, confirmed: true }, owner)).toMatchObject({ code: 'approval_required' });
      const action = registry.actions.get(tool);
      expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
      expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
      expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
      expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has(tool)).toBe(true);
      delete process.env.GATE_IB_BLOG_PUBLISH;
      expect(await run(tool, post)).toMatchObject({ code: 'gate_off' });
      process.env.GATE_IB_BLOG_PUBLISH = 'true';
    }
  });
});
