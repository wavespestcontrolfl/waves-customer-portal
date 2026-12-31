// The portal's own read of a new bid through PostgreSQL: which bids, once each, the monthly limit, and no quote until a person
// marks the bid Bid. The model and the mailbox are doubles; the page count, prices and bookings are real. Synthetic rows only.
const SKIP = !process.env.DATABASE_URL;
let mockPg;
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => mockPg[name](...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ getAttachment: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const { PDFDocument } = require('pdf-lib');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');
const { getAttachment } = require('../services/email/gmail-client');
const { normalizeModelId } = require('../services/llm-cost');
const { runBidAutoRead, monthCents } = require('../services/bid-desk/auto-read');
const { startDraft } = require('../services/bid-desk/draft');
const { saveBidUpdate } = require('../routes/admin-bid-desk');
const migration = require('../models/migrations/20261230070000_bid_auto_read');

const { primary, fallback } = MODELS.TEXT_POLICIES.highStakes;
const SCOPE = { client_name: 'Sample Pines', sites: [{ name: '', address: '1 Sample Way', homes: null, buildings: null, turf_sqft: null, building_sqft: null, lot_sqft: null, services: [{ service: 'pest', visits_per_year: 12 }] }], one_time: [], other_work: [], not_our_work: [] };
const JSON_REPLY = { requirements: [{ kind: 'price', kit_key: 'none', label: 'Per visit', detail: '', count: 1, limits: [], draft: '', document: 1, page: 1, quote: 'price per visit' }], rules: [], scope: SCOPE };
const ok = (usage = { input_tokens: 100000, output_tokens: 10000 }) => ({ ok: true, json: JSON_REPLY, provider: primary.provider, model: primary.model, usage, failures: [] });
const DAY = 24 * 60 * 60 * 1000;

(SKIP ? describe.skip : describe)('bids read by themselves (PostgreSQL)', () => {
  let database;
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const isolated = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) || (process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test');
    if (!isolated) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const doc = await PDFDocument.create();
    for (let i = 0; i < 10; i += 1) doc.addPage();
    getAttachment.mockResolvedValue(Buffer.from(await doc.save()));
  });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    mockPg = await database.transaction();
    await mockPg('bid_opportunities').update({ historical: true });
    await mockPg('bid_drafts').update({ auto_read_at: null });
    // $5 in and $25 out a million, and double from 200,000 prompt tokens.
    await mockPg('llm_model_prices').insert([primary, fallback].map(({ model, provider }) => ({
      model_key: normalizeModelId(model), provider, source: 'test', source_model_id: model, input_per_mtok: 5, output_per_mtok: 25, fetched_at: new Date(),
      pricing_tiers: JSON.stringify([{ min_prompt_tokens: 200000, input_per_mtok: 10, output_per_mtok: 50 }]),
    }))).onConflict('model_key').merge();
    process.env.GATE_BID_DRAFT = 'true';
    process.env.GATE_BID_AUTO_READ = 'true';
    dispatchWithFallback.mockReset().mockResolvedValue(ok());
  });
  afterEach(async () => {
    for (const name of ['GATE_BID_DRAFT', 'GATE_BID_AUTO_READ', 'BID_AUTO_READ_MONTH_CAP_CENTS']) delete process.env[name];
    await mockPg.rollback();
  });

  async function addBid({ pdf = true, ...over } = {}) {
    const emailId = randomUUID();
    await mockPg('emails').insert({ id: emailId, gmail_id: `g-${emailId}`, gmail_thread_id: `t-${emailId}`, from_address: 'buyer@fixture.example', subject: 'RFQ', body_text: 'x', received_at: new Date() });
    const [{ id }] = await mockPg('bid_opportunities').insert({ source: 'manual', status: 'new', project_title: 'Pest control services', first_email_id: emailId, ...over }).returning('id');
    await mockPg('bid_opportunity_emails').insert({ bid_id: id, email_id: emailId, kind: 'invite', received_at: new Date() });
    const [{ id: attachmentId }] = await mockPg('email_attachments').insert({ email_id: emailId, filename: pdf ? 'rfq.pdf' : 'map.png', mime_type: pdf ? 'application/pdf' : 'image/png', size_bytes: 10, gmail_attachment_id: 'att' }).returning('id');
    return { id, attachmentId };
  }
  const draftOf = (id) => mockPg('bid_drafts').where({ bid_id: id }).first();
  const bidOf = (id) => mockPg('bid_opportunities').where({ id }).first();

  test('either gate off: nothing is read', async () => {
    await addBid();
    delete process.env.GATE_BID_AUTO_READ;
    expect(await runBidAutoRead()).toBeNull();
    process.env.GATE_BID_AUTO_READ = 'true';
    delete process.env.GATE_BID_DRAFT;
    expect(await runBidAutoRead()).toBeNull();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('a new bid is read once, at its real cost', async () => {
    const { id } = await addBid();
    expect(await runBidAutoRead()).toBe(id);
    expect(await draftOf(id)).toMatchObject({ status: 'ready', requested_by: null });
    expect(await monthCents(mockPg)).toBeCloseTo(75); // 100,000 in at $5 and 10,000 out at $25 a million
    expect(await runBidAutoRead()).toBeNull();
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('only an open, current bid that names our trade and holds a file is read, soonest due first', async () => {
    await addBid({ project_title: 'Lot mowing' });
    await addBid({ project_title: 'Lobby renovation' });
    await addBid({ status: 'no_bid' });
    await addBid({ historical: true });
    await addBid({ pdf: false });
    await addBid({ due_at: new Date(Date.now() - DAY) });
    await addBid({ created_at: new Date(Date.now() - 8 * DAY) });
    const later = await addBid({ due_at: new Date(Date.now() + 9 * DAY) });
    const sooner = await addBid({ due_at: new Date(Date.now() + 2 * DAY) });
    expect([await runBidAutoRead(), await runBidAutoRead(), await runBidAutoRead()]).toEqual([sooner.id, later.id, null]);
  });

  test('an email a person wrote is read with no file; a portal notice that only points to its site is not', async () => {
    const ask = async (source) => {
      const { id } = await addBid({ pdf: false, source });
      const { first_email_id: emailId } = await bidOf(id);
      await mockPg('emails').where({ id: emailId }).update({ body_text: 'Please quote monthly pest control for the 185 homes at Sample Pines.' });
      return id;
    };
    await ask('buildingconnected');
    const direct = await ask('email_subject');
    expect([await runBidAutoRead(), await runBidAutoRead()]).toEqual([direct, null]);
    expect(dispatchWithFallback.mock.calls[0][1].documents).toHaveLength(1);
  });

  test('a bid a person already read is left alone', async () => {
    const { id, attachmentId } = await addBid();
    await (await startDraft({ bidId: id, attachmentIds: [attachmentId], added: [], actorId: null })).finished;
    expect(await runBidAutoRead()).toBeNull();
    expect(await monthCents(mockPg)).toBe(0);
  });

  test('a call the month has no room for is never sent, and the bid waits for a tap', async () => {
    process.env.BID_AUTO_READ_MONTH_CAP_CENTS = '80'; // the most ten pages can cost is over 80 cents
    const { id } = await addBid();
    await runBidAutoRead();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(await draftOf(id)).toMatchObject({ status: 'failed', error: 'This bid was not read by itself. Tap Draft to read it.' });
    expect(await monthCents(mockPg)).toBe(0);
    expect(await runBidAutoRead()).toBeNull();
  });

  test('the backup model is booked too, and a call that reported no usage keeps the most it could cost', async () => {
    const { id } = await addBid();
    dispatchWithFallback.mockImplementation(async (_policy, _payload, { beforeFallback }) => {
      const first = await monthCents(mockPg);
      expect(await beforeFallback(fallback)).toBe(true);
      expect(await monthCents(mockPg)).toBeCloseTo(first * 2);
      return { ok: false, reason: 'all_providers_failed', failures: [{ provider: primary.provider, reason: 'timeout' }, { provider: fallback.provider, reason: 'schema_invalid', usage: { input_tokens: 100000, output_tokens: 10000 } }] };
    });
    await runBidAutoRead();
    expect((await draftOf(id)).status).toBe('failed');
    expect(await monthCents(mockPg)).toBeCloseTo(86 + 75, -1);
  });

  test('a long bid is booked at the long-prompt rate', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 60; i += 1) doc.addPage();
    getAttachment.mockResolvedValueOnce(Buffer.from(await doc.save()));
    await addBid();
    let most;
    dispatchWithFallback.mockImplementation(async () => { most = await monthCents(mockPg); return ok(); });
    await runBidAutoRead();
    expect(most).toBeCloseTo(((12000 + 60 * 8000) * 10 + 16000 * 50) / 1e4);
  });

  test('a person reading the bid again does not take its cost off the month', async () => {
    const { id, attachmentId } = await addBid();
    await runBidAutoRead();
    await (await startDraft({ bidId: id, attachmentIds: [attachmentId], added: [], actorId: null })).finished;
    expect(await monthCents(mockPg)).toBeCloseTo(75);
  });

  test('an undecided bid gets no quote; marking it Bid starts one from the saved read', async () => {
    const { id } = await addBid();
    await runBidAutoRead();
    expect((await bidOf(id)).estimate_id).toBeNull();
    const saved = await saveBidUpdate(mockPg, id, { status: 'bid' });
    expect(saved.status).toBe(200);
    const { estimate_id: quoteId } = await bidOf(id);
    expect(await mockPg('estimates').where({ id: quoteId }).first()).toMatchObject({ status: 'draft', customer_name: 'Sample Pines' });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
  });

  test('the migration goes down and up twice', async () => {
    await migration.down(mockPg); await migration.down(mockPg);
    expect(await mockPg.schema.hasColumn('bid_drafts', 'auto_read_at')).toBe(false);
    await migration.up(mockPg); await migration.up(mockPg);
    expect(await mockPg.schema.hasColumn('bid_drafts', 'auto_cost_cents')).toBe(true);
  });
});
