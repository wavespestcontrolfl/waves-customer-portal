/**
 * The 7-day dictation pilot is over: a leftover GATE_DICTATION_PILOT_CAPTURE, even with a future date, saves
 * nothing, and both dictation routes answer with the words only. Goes with the purge (dictation-pilot-storage.js).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockSend = jest.fn();
const mockTranscribe = jest.fn();
let mockRole = 'admin';
jest.mock('@aws-sdk/client-s3', () => ({
  ...jest.requireActual('@aws-sdk/client-s3'),
  S3Client: class { send(cmd) { return mockSend(cmd); } },
}));
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['where', 'whereIn', 'join', 'leftJoin', 'select', 'orderBy', 'limit']) chain[m] = () => chain;
  chain.first = async () => null;
  const db = () => chain;
  db.raw = (sql) => sql;
  db.fn = { now: () => new Date() };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/call-recording-processor', () => ({
  ...jest.requireActual('../services/call-recording-processor'),
  transcribeWithOpenAI: (...args) => mockTranscribe(...args),
}));
jest.mock('../services/dictation-word-list', () => ({
  ...jest.requireActual('../services/dictation-word-list'),
  buildDictationHints: async () => ({ prompt: 'WORDS', meta: { bankSize: 9 } }),
}));
jest.mock('../services/fast-complete-voice-fill', () => ({
  ...jest.requireActual('../services/fast-complete-voice-fill'),
  transcribeVisitClip: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const express = require('express');
const config = require('../config');
const logger = require('../services/logger');
const { transcribeVisitClip } = require('../services/fast-complete-voice-fill');
const dispatch = require('../routes/admin-dispatch');

const CLIP = '11111111-1111-4111-8111-111111111111';
const savedEnv = { ...process.env };
const savedBucket = config.s3.bucket;
const logged = () => JSON.stringify([logger.info, logger.warn, logger.error].map((f) => f.mock.calls));
const flush = () => new Promise((r) => setTimeout(r, 20));

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/dictation', require('../routes/tech-dictation'));
  app.use('/api/admin/mic-test', require('../routes/admin-mic-test'));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
});
afterAll(async () => {
  process.env = savedEnv;
  config.s3.bucket = savedBucket;
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  jest.clearAllMocks();
  mockRole = 'admin';
  process.env.GATE_SERVER_DICTATION = 'true';
  process.env.GATE_DICTATION_PILOT_CAPTURE = '2999-12-31';
  config.s3.bucket = 'private-test';
  mockSend.mockResolvedValue({});
  mockTranscribe.mockResolvedValue({ text: 'treated the lanai' });
});

async function dictate() {
  const form = new FormData();
  form.append('duration_seconds', '6');
  form.append('audio', new Blob(['opus'], { type: 'audio/webm' }), 'd.webm');
  const res = await fetch(`${base}/tech/dictation?channel=tech_note`, { method: 'POST', body: form });
  await flush();
  return { status: res.status, body: await res.json() };
}

async function dictateVisitNote() {
  const stack = dispatch.stack.find((l) => l.route?.path === '/:serviceId/fast-complete/voice-fill/dictation').route.stack;
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  await stack[stack.length - 1].handle({
    params: { serviceId: 'visit-1' }, headers: {}, body: { duration_seconds: '6' }, technicianId: 'staff-1', techRole: mockRole,
    file: { buffer: Buffer.from('opus'), mimetype: 'audio/webm' },
  }, res, (err) => { throw err; });
  await flush();
  return res.json.mock.calls[0][0];
}

const postEdit = (body = {}) => fetch(`${base}/admin/mic-test/pilot-edits`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ clipIds: [CLIP], surface: 'sms', action: 'submitted', editPairs: [{ before: 'lanai', after: 'garage' }], finalText: 'garage', ...body }),
});

test('an admin clip is answered with its words and nothing is saved, on both routes', async () => {
  const { status, body } = await dictate();
  expect(status).toBe(200);
  expect(body.text).toMatch(/treated the lanai/i);
  expect(body).not.toHaveProperty('pilotClipId');
  transcribeVisitClip.mockResolvedValue({ ok: true, text: 'treated the lanai' });
  expect(await dictateVisitNote()).toEqual({ text: 'treated the lanai' });
  transcribeVisitClip.mockResolvedValue({ ok: false, reason: 'nothing_heard' });
  expect(await dictateVisitNote()).toEqual({ text: '' });
  expect(mockSend).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalled();
  expect(logged()).not.toMatch(/lanai/i);
});

test('the wording endpoint is gone', async () => {
  expect((await postEdit()).status).toBe(404);
  expect(mockSend).not.toHaveBeenCalled();
});
