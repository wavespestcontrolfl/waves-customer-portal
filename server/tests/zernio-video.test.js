/** One video to X or TikTok through Zernio, which answers before the site does. Zernio is a fake: nothing here posts. */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { postVideo } = require('../services/zernio-video');

const ASK = { platform: 'tiktok', text: 'A nest came down.', url: 'https://storage.test/v.mp4' };
const DUPLICATE = [409, { error: { code: 'duplicate_content', message: 'same', details: { existingPostId: 'old' } } }];
let accounts;
let create;
let legs;
let calls;
const asked = (method, path) => calls.filter((call) => call.method === method && call.path === path);
// The waits between looks are run at once.
const send = async (ask = ASK) => {
  const done = postVideo(ask).then((value) => ({ value }), (error) => ({ error }));
  await jest.advanceTimersByTimeAsync(4 * 60_000);
  return done;
};

beforeEach(() => {
  jest.useFakeTimers();
  accounts = [{ id: 'gone', status: 'disconnected' }, { id: 'acc', status: 'connected' }];
  create = [202, { id: 'new' }];
  legs = [{ status: 'pending' }, { status: 'published', platformPostId: 'tt1' }];
  calls = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, { method, body, headers }) => {
    const path = url.replace('https://api.zernio.com/v2', '');
    calls.push({ method, path, headers, body: body && JSON.parse(body) });
    const reply = (status, json) => new Response(JSON.stringify(json), { status });
    if (path.startsWith('/accounts')) return reply(200, { data: accounts });
    if (path === '/posts') return reply(...create);
    if (path.endsWith('/retries')) return reply(202, {});
    return reply(200, { platforms: [{ platform: ASK.platform, ...(legs.length > 1 ? legs.shift() : legs[0]) }] });
  });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); delete process.env.ZERNIO_TWITTER_ACCOUNT_ID; });

it('sends the video to the connected account as a public post about our own brand, and waits for TikTok', async () => {
  expect((await send()).value).toEqual({ platform: 'tiktok', postId: 'tt1', success: true, mediaType: 'video' });
  const [{ body, headers }] = asked('POST', '/posts');
  expect(headers['Idempotency-Key']).toBeTruthy();
  expect(body).toMatchObject({ content: ASK.text, publishNow: true, mediaItems: [{ type: 'video', url: ASK.url }] });
  expect(body.platforms).toEqual([{ platform: 'tiktok', accountId: 'acc', platformOptions: expect.objectContaining({ privacyLevel: 'PUBLIC_TO_EVERYONE', commercialContentType: 'brand_organic' }) }]);
});

it.each([
  ['none', []],
  ['one that was disconnected', [{ id: 'a', status: 'disconnected' }]],
  ['two', [{ id: 'a', status: 'connected' }, { id: 'b', status: 'connected' }]],
])('posts nothing with %s connected', async (_name, found) => {
  accounts = found;
  expect((await send()).error.uploadStarted).toBe(false);
  expect(asked('POST', '/posts')).toEqual([]);
});

it('takes the X account that is set when two are connected', async () => {
  process.env.ZERNIO_TWITTER_ACCOUNT_ID = 'b';
  accounts = [{ id: 'a', status: 'connected' }, { id: 'b', status: 'connected' }];
  legs = [{ status: 'pending' }];
  await send({ ...ASK, platform: 'twitter' });
  expect(asked('POST', '/posts')[0].body.platforms).toEqual([{ platform: 'twitter', accountId: 'b' }]);
});

it('says the site has nothing when it refused the video', async () => {
  legs = [{ status: 'failed', error: { message: 'Too long' } }];
  expect((await send()).error).toMatchObject({ uploadStarted: false, message: 'TikTok did not take the video: Too long' });
});

it.each([
  ['the site may have it', [{ status: 'failed', error: { message: '403: the post may already be live' } }]],
  ['the site never answered', [{ status: 'pending' }]],
])('does not know when %s', async (_name, answers) => {
  legs = answers;
  const { error } = await send();
  expect(error.uploadStarted).toBeUndefined();
  expect(error.message).not.toMatch(/\b4\d\d:/);
});

it('sends an earlier refused post of the same video again, not a second one', async () => {
  create = DUPLICATE;
  legs = [{ status: 'failed', error: { message: 'busy' } }, { status: 'published', platformPostId: 'tt2' }];
  expect((await send()).value.postId).toBe('tt2');
  expect(asked('POST', '/posts/old/retries')).toHaveLength(1);
});

it('leaves an earlier post of the same video alone when it is up', async () => {
  create = DUPLICATE;
  legs = [{ status: 'published', platformPostId: 'tt3' }];
  expect((await send()).value.postId).toBe('tt3');
  expect(asked('POST', '/posts/old/retries')).toEqual([]);
});
