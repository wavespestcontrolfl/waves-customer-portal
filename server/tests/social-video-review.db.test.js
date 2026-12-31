/** The office's side of social videos, on PostgreSQL. The sites are fakes: nothing here posts. */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

const mockReel = jest.fn();
const mockFacebook = jest.fn();
const REEL = { platform: 'instagram', postId: 'ig1', success: true, mediaType: 'reel' };
const mockSign = jest.fn(async (_s3, command) => `https://storage.test/${command.input.Key}`);
const mockYouTube = jest.fn();
const mockZernio = jest.fn();
const mockLinkedIn = jest.fn();
const mockGoogle = jest.fn();
const mockJudge = jest.fn();
const mockRunEdits = jest.fn();
const mockFlags = { dryRun: false };
const mockReady = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/social-videos/edit', () => ({ runEdits: mockRunEdits }));
jest.mock('../services/social-compliance-judge', () => ({ judgeSocialCopy: mockJudge }));
jest.mock('../services/social-media', () => ({
  validateContent: jest.requireActual('../services/social-media').validateContent,
  SOCIAL_FLAGS: mockFlags,
  assertSocialPublishingReady: mockReady,
  postToInstagramReel: mockReel,
  postToFacebookVideo: mockFacebook,
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: mockSign }));
jest.mock('../services/youtube-api', () => ({ isYouTubeConfigured: () => true, uploadSocialVideo: mockYouTube }));
jest.mock('../services/zernio-video', () => ({ postVideo: mockZernio }));
jest.mock('../services/linkedin', () => ({ createVideoPost: mockLinkedIn }));
jest.mock('../services/google-business', () => ({ addVideo: mockGoogle }));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('the office reviewing social videos', () => {
  const db = require('../models/db');
  const { waiting, post, postFinished, retry, reject } = require('../services/social-videos/review');
  const { engagementTargets } = require('../services/social-engagement');
  const BOTH = { platforms: ['instagram', 'facebook'], caption: 'A nest came down today.' };
  const NEW_SITES = ['tiktok', 'twitter', 'linkedin', 'gbp'];
  let id;
  const video = async (over = {}) => {
    [{ id }] = await db('social_videos').insert({
      scheduled_service_id: randomUUID(), clip_key: 'c.mov', video_key: 'v.mp4', poster_key: 'p.jpg', content_type: 'video/mp4', status: 'ready', headline: 'Wasps', ...over,
    }).returning('id');
  };
  const status = async () => (await db('social_videos').where({ id }).first('status')).status;
  const sites = async () => Object.fromEntries((await db('social_video_posts').where({ social_video_id: id })).map((row) => [row.platform, row.status]));
  const history = async () => (await db('social_media_posts').where({ source_type: 'social_video' })).map((row) => row.platforms_posted.map((site) => site.platform));
  const send = async (ask = BOTH) => { const { sent } = await post(id, ask); await sent; };
  const clean = async () => {
    await db('social_videos').del();
    await db('social_media_posts').where({ source_type: 'social_video' }).del();
  };

  beforeEach(async () => {
    mockFlags.dryRun = false;
    mockReady.mockReset().mockImplementation(async (site) => ({ ready: !NEW_SITES.includes(site) }));
    mockJudge.mockReset().mockResolvedValue({ ok: true, compliant: true, violations: [] });
    mockReel.mockReset().mockResolvedValue(REEL);
    mockFacebook.mockReset().mockResolvedValue({ platform: 'facebook', postId: 'fb1', success: true, mediaType: 'video' });
    await clean();
    await video();
  });
  afterAll(async () => { await clean(); await db.destroy(); });

  it('posts to the picked sites with the caption, and records them in the post history', async () => {
    await send();
    expect(mockReel).toHaveBeenCalledWith(BOTH.caption, 'https://storage.test/v.mp4');
    expect(mockFacebook).toHaveBeenCalledWith(BOTH.caption, null, 'https://storage.test/v.mp4');
    expect(await status()).toBe('posted');
    const [logged] = await db('social_media_posts').where({ source_type: 'social_video' });
    expect(logged).toMatchObject({ title: 'Wasps', description: BOTH.caption, status: 'published' });
    expect(logged.platforms_posted.map((site) => site.postId).sort()).toEqual(['fb1', 'ig1']);
    // What the likes and views sweep reads: Facebook answers for a video only when it is asked for as one.
    expect(engagementTargets(logged)).toEqual(expect.arrayContaining([{ platform: 'facebook', platformPostId: 'fb1', mediaType: 'video' }]));
    expect((await waiting()).videos).toEqual([]);
  });

  it('has a site in the post history as soon as it answers, while the other is still at work', async () => {
    let answer;
    mockReel.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { sent } = await post(id, BOTH);
    while ((await sites()).facebook !== 'posted') await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(await history()).toEqual([['facebook']]);
    answer(REEL);
    await sent;
    expect(await history()).toEqual([['facebook', 'instagram']]);
  });

  it('posts once when Post is pressed twice at the same moment', async () => {
    const asks = await Promise.allSettled([post(id, BOTH), post(id, BOTH)]);
    await Promise.all(asks.map((ask) => ask.value?.sent));
    expect(asks.map((ask) => ask.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(mockReel).toHaveBeenCalledTimes(1);
    expect(mockFacebook).toHaveBeenCalledTimes(1);
  });

  it('keeps a video whose one site refused it, and posts again to that site alone', async () => {
    mockReel.mockRejectedValueOnce(new Error('Instagram Reel container 400: bad'));
    await send();
    expect(await sites()).toEqual({ instagram: 'failed', facebook: 'posted' });
    expect((await waiting()).videos[0]).toMatchObject({ id, status: 'posting', posts: expect.arrayContaining([{ platform: 'instagram', status: 'failed' }]) });
    await expect(post(id, BOTH)).rejects.toMatchObject({ status: 409 });
    expect(await sites()).toEqual({ instagram: 'failed', facebook: 'posted' });
    await send({ ...BOTH, platforms: ['instagram'] });
    expect(await status()).toBe('posted');
    expect(await history()).toEqual([['facebook', 'instagram']]);
    expect(mockFacebook).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a lost answer', 'fetch failed', 'unsure'],
    ['an error on their side while publishing', 'Instagram Reel publish 500: oops', 'unsure'],
    ['a no while publishing', 'Instagram Reel publish 400: no', 'failed'],
    ['a video they could not take in', 'Instagram media not ready after 100s: null', 'failed'],
  ])('reads %s as %s: %s', async (_name, message, expected) => {
    mockReel.mockRejectedValue(new Error(message));
    await send({ ...BOTH, platforms: ['instagram'] });
    expect(await sites()).toEqual({ instagram: expected });
  });

  it('says it is unsure of an ask whose server died, and never asks again by itself', async () => {
    await db('social_videos').where({ id }).update({ status: 'posting' });
    await db('social_video_posts').insert({ social_video_id: id, platform: 'facebook', updated_at: new Date(Date.now() - 20 * 60000) });
    expect((await waiting()).videos[0].posts).toEqual([{ platform: 'facebook', status: 'unsure' }]);
    expect(mockFacebook).not.toHaveBeenCalled();
  });

  it.each(['held', 'failed', 'queued', 'editing', 'rejected', 'posted'])('never posts a %s video', async (state) => {
    await db('social_videos').where({ id }).update({ status: state });
    await expect(post(id, BOTH)).rejects.toMatchObject({ status: 409 });
    expect(mockReel).not.toHaveBeenCalled();
  });

  describe('to TikTok, X, LinkedIn and Google', () => {
    const LONG = `${'We took a paper wasp nest down by the door today. '.repeat(6)}\n#swfl #wasps`;
    let inStorage;
    let customer;
    let visit;
    const atVisit = async (over) => {
      await db('social_videos').del();
      await video({ scheduled_service_id: visit, seconds: 29.5, ...over });
    };
    beforeEach(async () => {
      process.env.GATE_SOCIAL_VIDEOS = 'true';
      mockReady.mockReset().mockResolvedValue({ ready: true });
      inStorage = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('film'));
      mockZernio.mockReset().mockImplementation(async ({ platform }) => ({ platform, postId: `${platform}1`, success: true }));
      mockLinkedIn.mockReset().mockResolvedValue({ platform: 'linkedin', postId: 'li1', success: true });
      mockGoogle.mockReset().mockResolvedValue({ name: 'locations/1/media/2' });
      [{ id: customer }] = await db('customers').insert({ first_name: 'Test', last_name: 'Visit', phone: '+15555550100', city: 'Venice', address_line1: '1 Test Ln' }).returning('id');
      [{ id: visit }] = await db('scheduled_services').insert({ customer_id: customer, scheduled_date: '2026-12-28', service_type: 'Pest Control', status: 'completed' }).returning('id');
    });
    afterEach(async () => {
      delete process.env.GATE_SOCIAL_VIDEOS;
      inStorage.mockRestore();
      await db('social_videos').del();
      await db('scheduled_services').where({ customer_id: customer }).del();
      await db('customers').where({ id: customer }).del();
    });

    it('posts a finished video to every open site by itself, with words that fit X and the office nearest the visit', async () => {
      await atVisit({ caption: LONG });
      await postFinished();
      expect(await sites()).toEqual({ instagram: 'posted', facebook: 'posted', tiktok: 'posted', twitter: 'posted', linkedin: 'posted', gbp: 'posted' });
      expect(mockZernio).toHaveBeenCalledWith({ platform: 'tiktok', text: LONG, url: 'https://storage.test/v.mp4' });
      const [{ text }] = mockZernio.mock.calls.map(([ask]) => ask).filter((ask) => ask.platform === 'twitter');
      expect(text).toBe('We took a paper wasp nest down by the door today. '.repeat(5).trim());
      expect(mockLinkedIn).toHaveBeenCalledWith({ text: LONG, title: 'Wasps', buffer: Buffer.from('film') });
      expect(mockGoogle).toHaveBeenCalledWith(expect.any(String), 'https://storage.test/v.mp4', 'venice');
      expect(mockReady).toHaveBeenCalledWith('gbp', 'venice');
    });

    it('takes the office nearest where the visit was, not the customer\'s own address', async () => {
      await db('scheduled_services').where({ id: visit }).update({ service_address_line1: '2 Other St', service_address_city: 'Parrish', service_address_zip: '34219' });
      await atVisit();
      await send({ ...BOTH, platforms: ['gbp'] });
      expect(mockGoogle).toHaveBeenCalledWith(expect.any(String), 'https://storage.test/v.mp4', 'parrish');
    });

    it('asks each site whether it is ready once, however many videos wait', async () => {
      await atVisit();
      await waiting();
      const once = mockReady.mock.calls.length;
      const [{ id: second }] = await db('scheduled_services').insert({ customer_id: customer, scheduled_date: '2026-12-27', service_type: 'Pest Control', status: 'completed' }).returning('id');
      await video({ seconds: 20, scheduled_service_id: second });
      mockReady.mockClear();
      expect((await waiting()).videos).toHaveLength(2);
      expect(mockReady).toHaveBeenCalledTimes(once);
    });

    it.each([[30.1], [null]])('leaves Google out for a video of %s seconds', async (seconds) => {
      await atVisit({ seconds });
      expect((await waiting()).videos[0].platforms).toEqual(['instagram', 'facebook', 'tiktok', 'twitter', 'linkedin']);
      await expect(post(id, { ...BOTH, platforms: ['gbp'] })).rejects.toMatchObject({ status: 400 });
      expect(mockGoogle).not.toHaveBeenCalled();
    });

    it('goes on to the next video when the first fits no open site', async () => {
      mockReady.mockImplementation(async (site) => ({ ready: site === 'gbp' }));
      const [{ id: second }] = await db('scheduled_services').insert({ customer_id: customer, scheduled_date: '2026-12-27', service_type: 'Pest Control', status: 'completed' }).returning('id');
      await atVisit({ caption: LONG, seconds: 45, created_at: new Date('2026-12-27T12:00:00Z') });
      await video({ caption: LONG, seconds: 20, scheduled_service_id: second });
      await postFinished();
      expect(mockGoogle).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['Google said no', { googleStatus: 400 }, 'failed'],
      ['Google broke', { googleStatus: 503 }, 'unsure'],
    ])('reads %s as %s', async (message, status_, expected) => {
      await atVisit();
      mockGoogle.mockRejectedValue(Object.assign(new Error(message), status_));
      await send({ ...BOTH, platforms: ['gbp'] });
      expect(await sites()).toEqual({ gbp: expected });
    });
  });

  describe('to YouTube', () => {
    const TUBE = { ...BOTH, platforms: ['youtube'] };
    let inStorage;
    beforeEach(() => {
      process.env.GATE_YOUTUBE_AUTO_POST = 'true';
      inStorage = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('film'));
      mockYouTube.mockReset().mockResolvedValue('yt1');
    });
    afterEach(() => { delete process.env.GATE_YOUTUBE_AUTO_POST; inStorage.mockRestore(); });

    it('sends the stored video with the headline as its title', async () => {
      await send(TUBE);
      expect(mockYouTube).toHaveBeenCalledWith({ title: 'Wasps', description: BOTH.caption, buffer: Buffer.from('film') });
      expect(await status()).toBe('posted');
    });

    it('is not offered with its own gate off', async () => {
      expect((await waiting()).videos[0].platforms).toEqual(['instagram', 'facebook', 'youtube']);
      delete process.env.GATE_YOUTUBE_AUTO_POST;
      expect((await waiting()).videos[0].platforms).toEqual(['instagram', 'facebook']);
      await expect(post(id, TUBE)).rejects.toMatchObject({ status: 400 });
    });

    it.each([[false, 'failed'], [true, 'unsure']])('with the upload started %s, reads an error as %s', async (uploadStarted, expected) => {
      mockYouTube.mockRejectedValue(Object.assign(new Error('timed out'), { uploadStarted }));
      await send(TUBE);
      expect(await sites()).toEqual({ youtube: expected });
    });

    it.each([
      ['missing from storage', async () => new Response('', { status: 404 })],
      ['cut off on its way from storage', async () => ({ ok: true, arrayBuffer: async () => { throw new Error('terminated'); } })],
    ])('reads a video %s as not posted', async (_name, reply) => {
      inStorage.mockImplementation(reply);
      await send(TUBE);
      expect(await sites()).toEqual({ youtube: 'failed' });
      expect(mockYouTube).not.toHaveBeenCalled();
    });
  });

  it('posts nothing in dry run, while paused, without a caption, or with a claim in it', async () => {
    mockFlags.dryRun = true;
    await expect(post(id, BOTH)).rejects.toMatchObject({ status: 400 });
    mockFlags.dryRun = false;
    mockReady.mockResolvedValue({ ready: false });
    await expect(post(id, BOTH)).rejects.toMatchObject({ status: 400 });
    expect((await waiting()).videos[0].platforms).toEqual([]);
    mockReady.mockResolvedValue({ ready: true });
    await expect(post(id, { ...BOTH, caption: ' ' })).rejects.toMatchObject({ status: 400 });
    await expect(post(id, { ...BOTH, caption: 'Guaranteed 100% effective.' })).rejects.toMatchObject({ status: 400 });
    mockJudge.mockResolvedValue({ ok: true, compliant: false, violations: ['Claims safety'] });
    await expect(post(id, BOTH)).rejects.toMatchObject({ status: 400, message: 'Claims safety' });
    expect(mockReel).not.toHaveBeenCalled();
    expect(await sites()).toEqual({});
  });

  describe('by itself', () => {
    const CAPTION = 'A nest came down today.';
    let visit;
    let customer;
    const finish = (change) => db('scheduled_services').where({ id: visit }).update(change);
    beforeEach(async () => {
      process.env.GATE_SOCIAL_VIDEOS = 'true';
      [{ id: customer }] = await db('customers').insert({ first_name: 'Test', last_name: 'Clip', phone: testPhone().slice(2) }).returning('id');
      [{ id: visit }] = await db('scheduled_services')
        .insert({ customer_id: customer, scheduled_date: '2026-12-27', service_type: 'Pest Control', status: 'completed' }).returning('id');
      await db('social_videos').where({ id }).update({ scheduled_service_id: visit, caption: CAPTION });
    });
    afterEach(async () => {
      delete process.env.GATE_SOCIAL_VIDEOS;
      await db('scheduled_services').where({ customer_id: customer }).del();
      await db('customers').where({ id: customer }).del();
    });

    it('posts a finished video to every open site, once', async () => {
      await postFinished();
      await postFinished();
      expect(await sites()).toEqual({ instagram: 'posted', facebook: 'posted' });
      expect(await status()).toBe('posted');
      expect(mockReel.mock.calls).toEqual([[CAPTION, 'https://storage.test/v.mp4']]);
      expect(mockFacebook).toHaveBeenCalledTimes(1);
    });

    it('posts once when two servers look at the same moment', async () => {
      await Promise.all([postFinished(), postFinished()]);
      expect(mockReel).toHaveBeenCalledTimes(1);
      expect(mockFacebook).toHaveBeenCalledTimes(1);
    });

    it('does not ask a site again that did not take the video', async () => {
      mockReel.mockRejectedValue(new Error('Instagram media 400: no'));
      await postFinished();
      await postFinished();
      expect(await sites()).toEqual({ instagram: 'failed', facebook: 'posted' });
      expect(mockReel).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['its visit is not completed', () => finish({ status: 'on_site' })],
      ['it is held', () => db('social_videos').where({ id }).update({ status: 'held' })],
      ['posting is paused', () => mockReady.mockResolvedValue({ ready: false })],
      ['the gate is off', () => { delete process.env.GATE_SOCIAL_VIDEOS; }],
    ])('waits while %s', async (_name, set) => {
      await set();
      await postFinished();
      expect(await sites()).toEqual({});
      expect(mockReel).not.toHaveBeenCalled();
    });

    it('stops before the next video when posting is paused while one goes up', async () => {
      const [next] = await db('scheduled_services')
        .insert({ customer_id: customer, scheduled_date: '2026-12-27', service_type: 'Pest Control', status: 'completed' }).returning('id');
      await video({ scheduled_service_id: next.id, caption: CAPTION });
      mockReel.mockImplementation(async () => { mockReady.mockResolvedValue({ ready: false }); return REEL; });
      await postFinished();
      expect(mockReel).toHaveBeenCalledTimes(1);
      expect(await status()).toBe('ready');
    });

    it('leaves a video alone that the office posted meanwhile, when it may already be on the site', async () => {
      mockFacebook.mockRejectedValue(new Error('timed out'));
      mockJudge.mockImplementationOnce(async () => {
        await send({ platforms: ['facebook'], caption: CAPTION });
        return { ok: true, compliant: true, violations: [] };
      });
      await postFinished();
      expect(mockFacebook).toHaveBeenCalledTimes(1);
      expect(await sites()).toEqual({ facebook: 'unsure' });
    });

    it('leaves refused words with the office, headline included, and does not ask again', async () => {
      mockJudge.mockResolvedValue({ ok: true, compliant: false, violations: ['Claims a permanent fix'] });
      await postFinished();
      await postFinished();
      expect(mockJudge.mock.calls).toEqual([[`Wasps\n${CAPTION}`]]);
      expect(await sites()).toEqual({});
      expect((await waiting()).videos).toMatchObject([{ status: 'ready', problems: [{ text: 'Claims a permanent fix' }] }]);
    });
  });

  it('rejects a video, but calls one that may be on a site posted', async () => {
    await reject(id);
    expect(await status()).toBe('rejected');
    await video({ status: 'posting' });
    await db('social_video_posts').insert({ social_video_id: id, platform: 'facebook' });
    await expect(reject(id)).rejects.toMatchObject({ status: 409 });
    await db('social_video_posts').update({ status: 'unsure' });
    await reject(id);
    expect(await status()).toBe('posted');
  });

  it('closes a video that is on every site when its server died before saying so', async () => {
    await db('social_videos').where({ id }).update({ status: 'posting' });
    await db('social_video_posts').insert({ social_video_id: id, platform: 'instagram', status: 'posted' });
    expect((await waiting()).videos).toEqual([]);
    expect(await status()).toBe('posted');
  });

  it('signs a link the same way for half an hour, good for at least that long after', async () => {
    const clock = jest.spyOn(Date, 'now');
    const signed = [];
    for (const at of ['10:00:05', '10:29:55', '10:30:05']) {
      const now = new Date(`2026-12-26T${at}Z`).getTime();
      clock.mockReturnValue(now);
      mockSign.mockClear();
      await waiting();
      const { signingDate, expiresIn } = mockSign.mock.calls[0][2];
      expect(signingDate.getTime() + expiresIn * 1000 - now).toBeGreaterThanOrEqual(30 * 60 * 1000);
      signed.push(signingDate.toISOString().slice(11, 16));
    }
    clock.mockRestore();
    expect(signed).toEqual(['10:00', '10:00', '10:30']);
  });

  it('sends a failed video through again, never a ready or held one', async () => {
    await expect(retry(id)).rejects.toMatchObject({ status: 409 });
    await db('social_videos').where({ id }).update({ status: 'held' });
    await expect(retry(id)).rejects.toMatchObject({ status: 409 });
    await db('social_videos').where({ id }).update({ status: 'failed', attempts: 2 });
    await retry(id);
    expect(await db('social_videos').where({ id }).first('status', 'attempts')).toEqual({ status: 'queued', attempts: 0 });
    expect(mockRunEdits).toHaveBeenCalled();
  });
});
