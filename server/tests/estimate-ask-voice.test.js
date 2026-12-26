const http = require('node:http');

const mockDb = jest.fn();
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/estimate-claim-sql', () => ({ callSideBlockForEstimateData: jest.fn(async () => false) }));
jest.mock('../routes/estimate-public', () => ({
  verifyEstimateAskToken: jest.fn(() => true),
  isEstimateAskAnswerable: jest.fn(() => true),
  estimateAskIpHash: jest.fn(() => 'iphash'),
  reserveAtomicEstimateAskBudget: jest.fn(async () => true),
}));
// The real cut needs ffmpeg: ask-voice-clip.test.js.
jest.mock('../services/ask-voice-clip', () => ({
  ...jest.requireActual('../services/ask-voice-clip'),
  cappedWav: jest.fn(async () => ({ wav: Buffer.from('thirty seconds at most'), seconds: 30 })),
}));
jest.mock('../services/call-recording-processor', () => ({
  transcribeWithOpenAI: jest.fn(async () => ({ text: ' Do you treat for ants? ' })),
  isImplausibleTranscript: jest.fn(() => false),
}));
// One caller makes every request here, more than the minute allows.
jest.mock('express-rate-limit', () => Object.assign(() => (req, res, next) => next(), { MemoryStore: class {} }));

const express = require('express');
const estimatePublic = require('../routes/estimate-public');
const { callSideBlockForEstimateData } = require('../utils/estimate-claim-sql');
const { cappedWav } = require('../services/ask-voice-clip');
const { transcribeWithOpenAI } = require('../services/call-recording-processor');

const TOKEN = 'a'.repeat(64);
const CLIP = Buffer.from('recorded audio');

let server;
let base;
let estimate;
beforeAll(async () => {
  mockDb.mockImplementation(() => ({ where: () => ({ first: async () => estimate }) }));
  const app = express();
  app.use('/api/public/estimates', require('../routes/estimate-ask-voice-public'));
  server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/public/estimates`;
});
afterAll(() => new Promise((resolve) => { server.close(resolve); }));
beforeEach(() => {
  process.env.GATE_ESTIMATE_ASK_VOICE = 'true';
  estimate = { id: 42, status: 'sent', estimate_data: '{}' };
  jest.clearAllMocks();
});
afterEach(() => { delete process.env.GATE_ESTIMATE_ASK_VOICE; });

async function say(clip, { type = 'audio/webm', token = TOKEN } = {}) {
  const form = new FormData();
  if (clip) form.append('audio', new Blob([clip], { type }), 'question');
  const res = await fetch(`${base}/${token}/ask-voice`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

test('a spoken question comes back as words', async () => {
  expect(await say(CLIP)).toEqual({ status: 200, body: { text: 'Do you treat for ants?' } });
  expect(await say(CLIP, { type: 'audio/mp4' })).toMatchObject({ status: 200 });
});

test('off answers 404 and reads nothing', async () => {
  delete process.env.GATE_ESTIMATE_ASK_VOICE;
  expect(await say(CLIP)).toEqual({ status: 404, body: { error: 'Not found' } });
  expect(mockDb).not.toHaveBeenCalled();
});

test('only the cut audio is paid for, on the model the cap is priced on', async () => {
  await say(CLIP);
  const [sent, options] = transcribeWithOpenAI.mock.calls[0];
  expect(sent.toString()).toBe('thirty seconds at most');
  expect(options.model).toBe('gpt-transcribe');
});

test('the day for all customers stays under $1', async () => {
  await say(CLIP);
  const buckets = estimatePublic.reserveAtomicEstimateAskBudget.mock.calls[0][0];
  const max = Object.fromEntries(buckets.map((b) => [b.bucket, b.max]));
  expect(max).toEqual({ 'estimate-ask-voice:est:42': 20, 'estimate-ask-voice:global': 400, 'estimate-ask-voice:ip:iphash': 40 });
  expect(max['estimate-ask-voice:global'] * 0.5 * 0.0045).toBeLessThanOrEqual(1);
});

test.each([
  ['spent', async () => false],
  ['unreadable', async () => { throw new Error('db down'); }],
])('a budget that is %s refuses and pays for nothing', async (_name, budget) => {
  estimatePublic.reserveAtomicEstimateAskBudget.mockImplementationOnce(budget);
  expect((await say(CLIP)).status).toBe(429);
  expect(transcribeWithOpenAI).not.toHaveBeenCalled();
});

test.each([
  ['no estimate', 404, () => { estimate = undefined; }],
  ['a call-side block', 404, () => callSideBlockForEstimateData.mockResolvedValueOnce(true)],
  ['no signed ask token', 403, () => estimatePublic.verifyEstimateAskToken.mockReturnValueOnce(false)],
  ['an expired estimate', 409, () => estimatePublic.isEstimateAskAnswerable.mockReturnValueOnce(false)],
])('%s is refused before any budget', async (_name, status, arrange) => {
  arrange();
  expect((await say(CLIP)).status).toBe(status);
  expect(estimatePublic.reserveAtomicEstimateAskBudget).not.toHaveBeenCalled();
});

test('a file that is not a recording never reaches the budget', async () => {
  cappedWav.mockRejectedValueOnce(new Error('no audio'));
  expect((await say(CLIP)).status).toBe(422);
  expect((await say(CLIP, { type: 'application/x-mpegurl' })).status).toBe(415);
  expect((await say(null)).status).toBe(400);
  expect((await say(Buffer.alloc(2 * 1024 * 1024 + 1))).status).toBe(413);
  expect(estimatePublic.reserveAtomicEstimateAskBudget).not.toHaveBeenCalled();
});

test('a clip with no words asks the customer to try again', async () => {
  transcribeWithOpenAI.mockResolvedValueOnce({ text: '' });
  expect((await say(CLIP)).status).toBe(422);
  transcribeWithOpenAI.mockResolvedValueOnce(null);
  expect((await say(CLIP)).status).toBe(502);
});
