/** A scheduled post that posts nowhere, end to end on PostgreSQL. The sites are fakes: nothing here posts. */
const mockPublish = jest.fn();
const mockPaused = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/social-media', () => ({
  DEFAULT_PUBLISH_PLATFORMS: jest.requireActual('../services/social-media').DEFAULT_PUBLISH_PLATFORMS,
  validateContent: jest.requireActual('../services/social-media').validateContent,
  SOCIAL_FLAGS: { automationEnabled: true, scheduledPosts: true, dryRun: false },
  isPausedByAdmin: mockPaused,
  publishToAll: mockPublish,
}));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('the Social page list of posts', () => {
  const db = require('../models/db');
  const scheduler = require('../services/content-scheduler');
  const { listPosts, fixPost, dismissPost } = require('../services/social-post-queue');
  const MARK = 'queue-test';
  const VIDEO = 'https://cdn.example.com/social-media/series-1.mp4';
  const CAPTIONS = { facebook: 'Roof rats walk right in.\nMore below.', instagram: 'Roof rats walk right in.' };
  const REJECTED = { success: false, platforms: ['facebook', 'instagram'].map((platform) => ({ platform, success: false, skipped: true, error: 'Compliance judge: promises a permanent fix' })) };
  let id;

  const add = async (over = {}) => {
    const [row] = await db('social_media_posts').insert({
      title: '2026-12-25-reel-chimney', source_type: 'series', source_guid: `${MARK}-${Math.random()}`, status: 'scheduled', publish_status: 'pending',
      scheduled_for: new Date(Date.now() - 60000), platforms_posted: JSON.stringify(['facebook', 'instagram']), custom_content: JSON.stringify(CAPTIONS), video_url: VIDEO, ...over,
    }).returning('id');
    return row.id;
  };
  const row = (which = id) => db('social_media_posts').where({ id: which }).first();
  const bells = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`social-post:${id}`]);
  // publishToAll folds each site's answer into the row before it returns.
  const answer = (result) => mockPublish.mockImplementationOnce(async ({ postId, priorResults = [] }) => {
    await db('social_media_posts').where({ id: postId }).update({ platforms_posted: JSON.stringify([...priorResults, ...result.platforms]), status: result.success || priorResults.length ? 'published' : 'failed' });
    return result;
  });
  const clean = async () => {
    await db('notifications').whereRaw("metadata->>'dedupeKey' LIKE 'social-post:%'").del();
    await db('social_media_posts').where('source_guid', 'like', `${MARK}%`).del();
  };

  beforeEach(async () => {
    mockPublish.mockReset();
    mockPaused.mockReset().mockResolvedValue(false);
    await clean();
    id = await add();
  });
  afterAll(async () => { await clean(); await db.destroy(); });

  test('a post every site turned down is listed as not posted, with its reason and one bell', async () => {
    answer({ success: false, platforms: [{ platform: 'facebook', success: false, error: 'Token expired' }, { platform: 'instagram', success: false, error: 'Token expired' }] });
    await scheduler.processScheduledPosts();
    expect(await row()).toMatchObject({ status: 'failed', publish_status: 'failed', published_at: null });
    const list = await listPosts();
    expect(list.notPosted.find((post) => post.id === id)).toMatchObject({ title: 'Roof rats walk right in.', sites: ['facebook', 'instagram'], reasons: ['Token expired'], canFix: true, captions: CAPTIONS });
    expect(list.posted.some((post) => post.id === id)).toBe(false);
    expect(await bells()).toHaveLength(1);
  });

  test('Fix puts the same post back on the schedule with its video, and closes the bell', async () => {
    answer(REJECTED);
    await scheduler.processScheduledPosts();
    expect((await row()).publish_status).toBe('compliance_rejected');
    await fixPost(id, { captions: { facebook: 'A steel cap keeps them out.' }, scheduledFor: '2030-01-05T09:15' });
    const fixed = await row();
    expect(fixed).toMatchObject({ status: 'scheduled', publish_status: 'pending', platforms_posted: ['facebook'], custom_content: { facebook: 'A steel cap keeps them out.' }, video_url: VIDEO });
    expect(fixed.scheduled_for.toISOString()).toBe('2030-01-05T14:15:00.000Z');
    expect((await bells())[0].done_at).toBeTruthy();
    expect((await listPosts()).next.some((post) => post.id === id)).toBe(true);
    await expect(fixPost(id, { captions: { facebook: 'Again' } })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('Fix refuses a site the post was not made for, an empty caption, and copy with a price in it', async () => {
    answer(REJECTED);
    await scheduler.processScheduledPosts();
    for (const captions of [{ gbp: 'Hello' }, { facebook: ' ' }, {}, null, { facebook: 'Pest control for $49 a month' }]) {
      await expect(fixPost(id, { captions })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect((await row()).publish_status).toBe('compliance_rejected');
  });

  test('Fix never offers a site the post is already on', async () => {
    await db('social_media_posts').where({ id }).update({ publish_status: 'failed', platforms_posted: JSON.stringify([{ platform: 'facebook', success: true }, { platform: 'instagram', success: false, error: 'x' }]) });
    expect((await listPosts()).notPosted.find((post) => post.id === id).captions).toEqual({ instagram: CAPTIONS.instagram });
    await expect(fixPost(id, { captions: CAPTIONS })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('a pause that lands mid-run keeps the post waiting; a whole-post refusal keeps its sites', async () => {
    mockPublish.mockResolvedValueOnce({ success: false, platforms: [{ platform: 'all', skipped: 'Automation is paused' }] });
    await scheduler.processScheduledPosts();
    expect(await row()).toMatchObject({ status: 'scheduled', publish_status: 'pending' });
    mockPublish.mockResolvedValueOnce({ success: false, platforms: [{ platform: 'all', skipped: 'AFFILIATE_LINK_IN_UNAPPROVED_CHANNEL' }] });
    await scheduler.processScheduledPosts();
    expect((await listPosts()).notPosted.find((post) => post.id === id)).toMatchObject({ sites: ['facebook', 'instagram'], reasons: ['Its link is an affiliate link'] });
  });

  test('a post saved with no sites offers the default ones, so it can be fixed', async () => {
    await db('social_media_posts').where({ id }).update({ publish_status: 'failed', platforms_posted: '[]' });
    expect(Object.keys((await listPosts()).notPosted.find((post) => post.id === id).captions)).toEqual(['facebook', 'instagram', 'linkedin', 'gbp']);
    await fixPost(id, { captions: { gbp: 'Roof rats walk right in.' } });
    expect((await row()).platforms_posted).toEqual(['gbp']);
  });

  test('fixing the rest of a post keeps the site it is already on, and never sends it there again', async () => {
    const facebook = { platform: 'facebook', success: true, postId: 'fb-1' };
    await db('social_media_posts').where({ id }).update({ publish_status: 'failed', status: 'failed', platforms_posted: JSON.stringify([facebook, { platform: 'instagram', success: false, error: 'x' }]) });
    await fixPost(id, { captions: { instagram: CAPTIONS.instagram } });
    answer({ success: false, platforms: [{ platform: 'instagram', success: false, error: 'Reel refused' }] });
    await scheduler.processScheduledPosts();
    expect(mockPublish.mock.calls.at(-1)[0]).toMatchObject({ channels: ['instagram'], priorResults: [facebook] });
    expect(await row()).toMatchObject({ status: 'published', publish_status: 'published', platforms_posted: [facebook, { platform: 'instagram', success: false }] });
    expect((await listPosts()).posted.find((post) => post.id === id)).toMatchObject({ sites: ['facebook', 'instagram'], failedSites: ['instagram'] });
  });

  test('a post refused for its link offers no Fix, only leaving it unposted', async () => {
    const { containsAffiliateMaterial } = require('../services/content/content-guardrails');
    const link = 'https://www.amazon.com/dp/B000000000?tag=synthetic-20';
    expect(containsAffiliateMaterial(link)).toBe(true);
    await db('social_media_posts').where({ id }).update({ publish_status: 'failed', source_url: link });
    expect((await listPosts()).notPosted.find((post) => post.id === id).captions).toEqual({});
    await expect(fixPost(id, { captions: CAPTIONS })).rejects.toMatchObject({ statusCode: 400 });
    await dismissPost(id);
  });

  test('a typed post tried again reuses the picture the first try saved', async () => {
    const image = 'https://cdn.example.com/social-media/post-1.jpg';
    await db('social_media_posts').where({ id }).update({ source_type: 'scheduled', video_url: null, image_url: image, publish_status: 'failed', status: 'failed' });
    await fixPost(id, { captions: { instagram: CAPTIONS.instagram } });
    answer(REJECTED);
    await scheduler.processScheduledPosts();
    expect(mockPublish.mock.calls.at(-1)[0]).toMatchObject({ postId: id, imageUrl: image });
  });

  test('LinkedIn is not offered again when it refused the link card, which a caption cannot change', async () => {
    const card = { platform: 'linkedin', success: false, linkCard: true, error: 'Compliance judge: promises a permanent fix' };
    await db('social_media_posts').where({ id }).update({ publish_status: 'compliance_rejected', status: 'compliance_rejected', platforms_posted: JSON.stringify([card, { platform: 'facebook', success: false, error: 'x' }]) });
    expect(Object.keys((await listPosts()).notPosted.find((post) => post.id === id).captions)).toEqual(['facebook']);
    await expect(fixPost(id, { captions: { linkedin: 'New words' } })).rejects.toMatchObject({ statusCode: 400 });
    await db('social_media_posts').where({ id }).update({ platforms_posted: JSON.stringify([card]) });
    expect((await listPosts()).notPosted.find((post) => post.id === id).captions).toEqual({});
  });

  test('a dismissed post leaves the list, closes its bell and can no longer be fixed', async () => {
    answer(REJECTED);
    await scheduler.processScheduledPosts();
    await dismissPost(id);
    expect((await listPosts()).notPosted.some((post) => post.id === id)).toBe(false);
    expect((await bells())[0].done_at).toBeTruthy();
    await expect(fixPost(id, { captions: CAPTIONS })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('leaving the rest of a partly posted one unposted keeps it in Posted', async () => {
    await db('social_media_posts').where({ id }).update({ publish_status: 'failed', status: 'failed', platforms_posted: JSON.stringify([{ platform: 'facebook', success: true }, { platform: 'instagram', success: false, error: 'x' }]) });
    await dismissPost(id);
    const list = await listPosts();
    expect(list.notPosted.some((post) => post.id === id)).toBe(false);
    expect(list.posted.find((post) => post.id === id)).toMatchObject({ failedSites: ['instagram'] });
  });

  test('a post that went out on one site is posted, and says which site failed', async () => {
    answer({ success: true, platforms: [{ platform: 'facebook', success: true }, { platform: 'instagram', success: false, error: 'Reel refused' }] });
    await scheduler.processScheduledPosts();
    expect((await listPosts()).posted.find((post) => post.id === id)).toMatchObject({ failedSites: ['instagram'], reasons: ['Reel refused'], canFix: false });
  });

  test('a posted one says which site was skipped and why, and leaves out a site that is switched off', async () => {
    answer({ success: true, platforms: [{ platform: 'facebook', success: true }, { platform: 'instagram', skipped: 'Image hosting not configured' }, { platform: 'linkedin', skipped: 'LINKEDIN_COMPANY_ID not set' }, { platform: 'gbp', skipped: 'Disabled' }] });
    await scheduler.processScheduledPosts();
    expect((await listPosts()).posted.find((post) => post.id === id)).toMatchObject({ sites: ['facebook', 'instagram', 'linkedin'], failedSites: ['instagram', 'linkedin'], reasons: ['Image hosting not configured', 'That site is not set up'] });
  });

  test('a post up on one Google profile names the one it missed', async () => {
    answer({ success: true, platforms: [{ platform: 'gbp', location: 'venice', success: true }, { platform: 'gbp', location: 'bradenton', success: false, error: 'Signed out' }] });
    await scheduler.processScheduledPosts();
    expect((await listPosts()).posted.find((post) => post.id === id)).toMatchObject({ failedSites: ['gbp'], failedPlaces: ['bradenton'] });
  });

  test('an unscheduled Autopilot draft that failed is never offered a Fix', async () => {
    const draft = await add({ source_type: 'campaign_builder', status: 'failed', publish_status: 'failed', scheduled_for: null });
    expect((await listPosts()).notPosted.some((post) => post.id === draft)).toBe(false);
    await expect(fixPost(draft, { captions: CAPTIONS })).rejects.toMatchObject({ statusCode: 409 });
  });
});
