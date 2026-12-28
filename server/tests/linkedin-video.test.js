/** A video on the company page: sent in LinkedIn's parts, then posted. LinkedIn is a fake: nothing here posts. */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
const linkedin = require('../services/linkedin');

const ASK = { text: 'A nest came down.', title: 'Wasps', buffer: Buffer.from('abcdef') };
let calls;
let status;
let posted;
beforeEach(() => {
  jest.useFakeTimers();
  linkedin.companyId = '77';
  jest.spyOn(linkedin, '_getValidAccessToken').mockResolvedValue('token');
  calls = [];
  status = ['PROCESSING', 'AVAILABLE'];
  posted = new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:ugcPost:1' } });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, { method, body }) => {
    calls.push([method, url, body]);
    if (url.includes('initializeUpload')) {
      return Response.json({ value: { video: 'urn:li:video:9', uploadToken: 't', uploadInstructions: [{ uploadUrl: 'https://up/1', firstByte: 0, lastByte: 3 }, { uploadUrl: 'https://up/2', firstByte: 4, lastByte: 5 }] } });
    }
    if (url.startsWith('https://up/')) return new Response('', { headers: { etag: url.slice(-1) } });
    if (url.includes('finalizeUpload')) return new Response('');
    if (url.endsWith('/rest/posts')) return posted;
    return Response.json({ status: status.length > 1 ? status.shift() : status[0] });
  });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
const send = async () => {
  const done = linkedin.createVideoPost(ASK).then((value) => ({ value }), (error) => ({ error }));
  await jest.advanceTimersByTimeAsync(3 * 60_000);
  return done;
};

it('sends every part, finishes, waits until the video is ready, and posts it as the company', async () => {
  expect((await send()).value).toEqual({ platform: 'linkedin', postId: 'urn:li:ugcPost:1', success: true, mediaType: 'video' });
  expect(calls.filter(([, url]) => url.startsWith('https://up/')).map(([, , body]) => String(body))).toEqual(['abcd', 'ef']);
  const finish = calls.find(([, url]) => url.includes('finalizeUpload'));
  expect(JSON.parse(finish[2])).toEqual({ finalizeUploadRequest: { video: 'urn:li:video:9', uploadToken: 't', uploadedPartIds: ['1', '2'] } });
  expect(JSON.parse(calls.at(-1)[2])).toMatchObject({ author: 'urn:li:organization:77', commentary: ASK.text, visibility: 'PUBLIC', content: { media: { id: 'urn:li:video:9', title: 'Wasps' } } });
});

it.each(['PROCESSING_FAILED', 'PROCESSING'])('says LinkedIn has nothing when the video stays %s', async (stuck) => {
  status = [stuck];
  expect((await send()).error.uploadStarted).toBe(false);
  expect(calls.some(([, url]) => url.endsWith('/rest/posts'))).toBe(false);
});

it('does not say LinkedIn has nothing when the post itself broke', async () => {
  posted = new Response('oops', { status: 500 });
  expect((await send()).error.uploadStarted).toBeUndefined();
});
