/**
 * GATE_DICTATION_PILOT_CAPTURE: only an ADMIN login, only while the ET date holds, only then a
 * pilotClipId; S3 trouble never reaches the person dictating; no words in the logs.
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
const featureGates = require('../config/feature-gates');
const dispatch = require('../routes/admin-dispatch');

const CLIP = '11111111-1111-4111-8111-111111111111';
const savedEnv = { ...process.env };
const savedBucket = config.s3.bucket;
const puts = () => mockSend.mock.calls.map(([cmd]) => cmd.input);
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
  jest.spyOn(featureGates, 'isEnabled').mockRestore();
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

describe('the gate', () => {
  const at = (value, iso) => featureGates.dictationPilotCaptureLive({ GATE_DICTATION_PILOT_CAPTURE: value }, new Date(iso));
  test('holds through the end of its Eastern day and turns itself off after', () => {
    expect(at('2026-12-29', '2026-12-22T12:00:00Z')).toBe(true);
    expect(at('2026-12-29', '2026-12-30T04:59:59Z')).toBe(true);
    expect(at('2026-12-29', '2026-12-30T05:00:00Z')).toBe(false);
  });
  test.each([undefined, '', 'off', 'true', '2026-13-45', '2026-02-30', '2026-12-29 ', '9999'])('%p reads as off', (value) => {
    expect(at(value, '2026-01-01T12:00:00Z')).toBe(false);
  });
});

describe('capture on the two dictation routes', () => {
  test('an admin clip is saved, including one where nothing was heard', async () => {
    const { body } = await dictate();
    expect(body.pilotClipId).toMatch(/^[0-9a-f-]{36}$/);
    expect(puts().map((p) => p.Key.split('/').pop()).sort()).toEqual([`${body.pilotClipId}.json`, `${body.pilotClipId}.webm`]);
    expect(logged()).not.toMatch(/lanai/);

    mockSend.mockClear();
    mockTranscribe.mockResolvedValue({ text: '' });
    expect((await dictate()).body).toMatchObject({ text: '', pilotClipId: expect.any(String) });
    expect(puts()).toHaveLength(2);
  });

  test('an admin visit note is saved, including one where nothing was heard', async () => {
    transcribeVisitClip.mockResolvedValue({ ok: true, text: 'treated the lanai' });
    expect(await dictateVisitNote()).toMatchObject({ text: 'treated the lanai', pilotClipId: expect.any(String) });
    expect(puts()).toHaveLength(2);
    transcribeVisitClip.mockResolvedValue({ ok: false, reason: 'nothing_heard' });
    expect(await dictateVisitNote()).toMatchObject({ text: '', pilotClipId: expect.any(String) });
    expect(puts()).toHaveLength(4);
  });

  test.each([
    ['a technician login', () => { mockRole = 'technician'; }],
    ['an expired date', () => { process.env.GATE_DICTATION_PILOT_CAPTURE = '2026-01-01'; }],
    ['no gate', () => { delete process.env.GATE_DICTATION_PILOT_CAPTURE; }],
    ['cron jobs (and so the 7-day deletion) off', () => { jest.spyOn(featureGates, 'isEnabled').mockImplementation((name) => name !== 'cronJobs'); }],
    ['no bucket', () => { config.s3.bucket = undefined; }],
  ])('%s saves nothing and gets the plain answer', async (_name, arrange) => {
    arrange();
    transcribeVisitClip.mockResolvedValue({ ok: true, text: 'treated the lanai' });
    const { status, body } = await dictate();
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('pilotClipId');
    expect(await dictateVisitNote()).toEqual({ text: 'treated the lanai' });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('a card number the transcriber already masked still keeps the recording out, on both routes', async () => {
    mockTranscribe.mockResolvedValue({ text: 'card is [card ending 1111]', panCount: 1 });
    await dictate();
    transcribeVisitClip.mockResolvedValue({ ok: true, text: 'card is [card ending 1111]', panCount: 1 });
    await dictateVisitNote();
    expect(puts()).toHaveLength(2);
    for (const put of puts()) {
      expect(put.Key).toMatch(/\.json$/);
      expect(JSON.parse(put.Body.toString())).toMatchObject({ audioKey: null, audioWithheld: 'card_number' });
    }
  });

  test('S3 failing leaves the words intact and logs only an error code', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('lanai secret'), { name: 'AccessDenied' }));
    const { status, body } = await dictate();
    expect(status).toBe(200);
    expect(body.text).toMatch(/lanai/i);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/clip save failed .*code=AccessDenied/));
    expect(logged()).not.toMatch(/lanai/);
  });

  test('S3 hanging does not hold up the answer', async () => {
    mockSend.mockReturnValue(new Promise(() => {}));
    expect((await dictate()).status).toBe(200);
  });
});

describe('POST /api/admin/mic-test/pilot-edits', () => {
  test('saves a scrubbed edit for an admin and logs no words', async () => {
    const res = await postEdit({ finalText: 'garage 4111 1111 1111 1111', etDate: '2020-01-01' });
    expect(res.status).toBe(201);
    const { editId } = await res.json();
    expect(puts()).toHaveLength(1);
    expect(puts()[0].Key).toMatch(new RegExp(`/edit-${editId}\\.json$`));
    expect(puts()[0].Key).not.toMatch(/2020-01-01/);
    expect(puts()[0].Body.toString()).not.toMatch(/4111 1111/);
    expect(logged()).not.toMatch(/lanai|garage/);
  });

  test('403 for a technician, 404 when off or expired, 400 for a bad body; none saves anything', async () => {
    mockRole = 'technician';
    expect((await postEdit()).status).toBe(403);
    mockRole = 'admin';
    expect((await postEdit({ clipIds: ['nope'] })).status).toBe(400);
    process.env.GATE_DICTATION_PILOT_CAPTURE = '2026-01-01';
    expect((await postEdit()).status).toBe(404);
    delete process.env.GATE_DICTATION_PILOT_CAPTURE;
    expect((await postEdit()).status).toBe(404);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
