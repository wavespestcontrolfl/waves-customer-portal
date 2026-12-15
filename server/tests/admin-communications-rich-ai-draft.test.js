'use strict';

const express = require('express');
const http = require('http');

const mockBuildRichSmsContext = jest.fn();
const mockDispatchWithFallback = jest.fn();
const mockIsRecruitingPhone = jest.fn(async () => false);

jest.mock('../models/db', () => {
  const fn = jest.fn(() => {
    const q = {};
    for (const m of ['where', 'whereRaw', 'whereIn', 'whereNull', 'orderBy', 'limit', 'select', 'modify']) q[m] = () => q;
    q.first = async () => null;
    q.then = (resolve) => Promise.resolve([]).then(resolve);
    q.catch = (reject) => Promise.resolve([]).catch(reject);
    return q;
  });
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/sms-rich-context', () => ({
  buildRichSmsContext: (...a) => mockBuildRichSmsContext(...a),
  renderCanonicalOnetimeEstimateSentence: jest.fn(() => null),
}));
jest.mock('../services/sms-shadow-drafter', () => ({ hasBannedCustomerCopy: jest.fn(() => false) }));
jest.mock('../services/sms-label-facts', () => ({
  askedLabelKinds: jest.fn(() => []),
  stripLabelSentences: jest.fn((t) => t),
}));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: (...a) => mockDispatchWithFallback(...a) }));
jest.mock('../utils/recruiting-thread-scope', () => ({ isRecruitingPhone: (...a) => mockIsRecruitingPhone(...a), excludeRecruitingSmsLog: (q) => q }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    const role = req.headers['x-role'] || 'admin';
    req.techRole = role;
    req.technicianId = role === 'admin' ? 'admin-1' : 'tech-1';
    req.technician = { id: req.technicianId, role };
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const router = require('../routes/admin-communications');

let server;
let base;
let savedGate;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/communications', router);
  server = http.createServer(app).listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

beforeEach(() => {
  jest.clearAllMocks();
  savedGate = process.env.GATE_SMS_RICH_AI_DRAFT;
  delete process.env.GATE_SMS_RICH_AI_DRAFT;
});

afterEach(() => {
  if (savedGate === undefined) delete process.env.GATE_SMS_RICH_AI_DRAFT;
  else process.env.GATE_SMS_RICH_AI_DRAFT = savedGate;
});

async function postDraft(role, body) {
  const res = await fetch(`${base}/api/admin/communications/ai-draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-role': role },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe('POST /api/admin/communications/ai-draft rich mode & legacy brand fix', () => {
  test('gate OFF uses customerCopy policy, Waves brand (not Waves Pest Control), and main line phone', async () => {
    mockDispatchWithFallback.mockResolvedValueOnce({ ok: true, text: 'Hi, this is Waves. Happy to help!' });
    const res = await postDraft('admin', { customerPhone: '+19415550142', lastMessage: 'Ants in Sarasota' });
    expect(res.status).toBe(200);
    expect(res.json.draft).toBe('Hi, this is Waves. Happy to help!');
    expect(res.json.rich).toBeUndefined();
    expect(mockDispatchWithFallback.mock.calls[0][0].name).toBe('customerCopy');
    const promptText = mockDispatchWithFallback.mock.calls[0][1].text;
    expect(promptText).toContain('under 160 characters');
    expect(promptText).not.toMatch(/Waves Pest Control/i);
    expect(promptText).toContain('(941) 297-5749');
    expect(promptText).not.toContain('(941) 318-7612');
    expect(mockBuildRichSmsContext).not.toHaveBeenCalled();
  });

  test('gate ON keeps legacy 160-char path when client omits rich: true (prevents truncation on old composer)', async () => {
    process.env.GATE_SMS_RICH_AI_DRAFT = 'true';
    mockDispatchWithFallback.mockResolvedValueOnce({ ok: true, text: 'Hi, this is Waves. Happy to help!' });
    const res = await postDraft('admin', { customerPhone: '+19415550142', lastMessage: 'Hi' });
    expect(res.status).toBe(200);
    expect(res.json.rich).toBeUndefined();
    expect(mockBuildRichSmsContext).not.toHaveBeenCalled();
  });

  test('gate ON refuses technicians with 403 before reading cross-channel records', async () => {
    process.env.GATE_SMS_RICH_AI_DRAFT = 'true';
    const res = await postDraft('technician', { rich: true, customerPhone: '+19415550142', lastMessage: 'Hi' });
    expect(res.status).toBe(403);
    expect(mockBuildRichSmsContext).not.toHaveBeenCalled();
  });

  test('gate ON refuses spoke-brand line with 403', async () => {
    process.env.GATE_SMS_RICH_AI_DRAFT = 'true';
    mockBuildRichSmsContext.mockResolvedValueOnce({ blocked: true, code: 'SPOKE_LINE_HELD', reason: 'Spoke held' });
    const res = await postDraft('admin', { rich: true, customerPhone: '+19415550142', lastMessage: 'Hi' });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('SPOKE_LINE_HELD');
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
  });

  test('gate ON forwards fromNumber to buildRichSmsContext and refuses LINE_MISMATCH with 403', async () => {
    process.env.GATE_SMS_RICH_AI_DRAFT = 'true';
    mockBuildRichSmsContext.mockResolvedValueOnce({
      blocked: true,
      code: 'LINE_MISMATCH',
      reason: 'Selected sending line does not match this conversation thread.',
    });
    const res = await postDraft('admin', { rich: true, customerPhone: '+19415550142', fromNumber: '+19412975749', lastMessage: 'Hi' });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('LINE_MISMATCH');
    expect(mockBuildRichSmsContext).toHaveBeenCalledWith(expect.objectContaining({ fromNumber: '+19412975749' }));
    expect(mockDispatchWithFallback).not.toHaveBeenCalled();
  });

  test('gate ON runs real handleRichAiDraftRequest + draftRichSmsReply returning spaced draft, ownerContext, mismatchWarning, and segments', async () => {
    process.env.GATE_SMS_RICH_AI_DRAFT = 'true';
    mockBuildRichSmsContext.mockResolvedValueOnce({
      blocked: false,
      activeLine: { number: '+19414910407', label: 'GBP — Sarasota', brand: 'Waves' },
      inboundText: 'Ants and mosquitoes in Sarasota',
      recentInboundTexts: ['Ants and mosquitoes in Sarasota'],
      factsBlock: 'ET CALENDAR: Today Mon Dec 7',
      ownerContext: ['Line: GBP — Sarasota', 'Draft quote EST-2026-9001 on file'],
      estimates: [{ id: 'e1', slug: 'EST-2026-9001', status: 'draft', services: ['General Pest Control'], priceAllowed: false }],
      paymentSentences: [],
      labelFactsText: '',
      sourcesUsed: ['sms', 'estimates'],
    });
    mockDispatchWithFallback.mockResolvedValueOnce({
      ok: true,
      text: JSON.stringify({
        draft: 'Hi, this is Waves.\n\nWe cover ants inside and outside.',
        extractedServices: ['pest', 'mosquito'],
      }),
    });
    const res = await postDraft('admin', { rich: true, customerPhone: '+19415550142', lastMessage: 'Ants and mosquitoes' });
    expect(res.status).toBe(200);
    expect(res.json.rich).toBe(true);
    expect(res.json.draft).toContain('\n\n');
    expect(res.json.ownerContext).toHaveLength(2);
    expect(res.json.mismatchWarning).toContain('mosquito');
    expect(res.json.segments).toBe(1);
    expect(mockDispatchWithFallback.mock.calls[0][0].name).toBe('smsRichDraft');
  });
});
