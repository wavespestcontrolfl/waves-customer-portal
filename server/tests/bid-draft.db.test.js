// Bid drafting through PostgreSQL and its routes: the gate, one paid read at a time, a late answer, and typed answers.
// Synthetic rows only. Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;
let mockPg;
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => mockPg[name](...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ getAttachment: jest.fn(async () => Buffer.from('%PDF-')) }));
jest.mock('../services/bid-desk/draft-reader', () => ({ ...jest.requireActual('../services/bid-desk/draft-reader'), readDocuments: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (req, _res, next) => { req.technicianId = 'actor-1'; next(); }, requireAdmin: (_req, _res, next) => next() }));

const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');
const { readDocuments, DraftReadError } = require('../services/bid-desk/draft-reader');
const migration = require('../models/migrations/20261230020000_bid_drafts');
const approvalMigration = require('../models/migrations/20261230060000_bid_draft_approval');

const RESULT = { documents: [{ name: 'rfq.pdf', pages: 3, attachment_ids: [] }], rules: [], requirements: [
  { id: 'price:per-visit', kind: 'price', kit_key: null, label: 'Per visit', detail: '', count: 1, limits: [], draft: '', document: 1, page: 2 },
  { id: 'reference', kind: 'reference', kit_key: null, label: 'References', detail: '', count: 3, limits: [], draft: '', document: 1, page: 3 },
] };

(SKIP ? describe.skip : describe)('bid drafts (PostgreSQL)', () => {
  let database; let server; let base; let bidId; let attachmentId;
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const isolated = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) || (process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test');
    if (!isolated) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/b', require('../routes/admin-bid-desk'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/b`;
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });
  beforeEach(async () => {
    mockPg = await database.transaction();
    process.env.GATE_BID_DRAFT = 'true';
    readDocuments.mockReset().mockResolvedValue(RESULT);
    const emailId = randomUUID();
    await mockPg('emails').insert({ id: emailId, gmail_id: `g-${emailId}`, gmail_thread_id: `t-${emailId}`, from_address: 'buyer@fixture.example', subject: 'RFQ', body_text: 'x', received_at: new Date() });
    [{ id: bidId }] = await mockPg('bid_opportunities').insert({ source: 'manual', status: 'new', first_email_id: emailId }).returning('id');
    await mockPg('bid_opportunity_emails').insert({ bid_id: bidId, email_id: emailId, kind: 'invite', received_at: new Date() });
    [{ id: attachmentId }] = await mockPg('email_attachments').insert({ email_id: emailId, filename: 'rfq.pdf', mime_type: 'application/pdf', size_bytes: 10, gmail_attachment_id: 'att' }).returning('id');
  });
  afterEach(async () => { delete process.env.GATE_BID_DRAFT; await mockPg.rollback(); });

  const call = async (method, path, body) => {
    const res = await fetch(`${base}/${bidId}/draft${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const row = () => mockPg('bid_drafts').where({ bid_id: bidId }).first();
  const until = async (status) => { for (let i = 0; i < 50 && (await row())?.status !== status; i += 1) await new Promise((r) => { setTimeout(r, 20); }); return row(); };
  const start = () => call('POST', '', { attachment_ids: [attachmentId] });

  test('off: no draft, no routes, and nothing is read', async () => {
    delete process.env.GATE_BID_DRAFT;
    expect((await start()).status).toBe(404);
    expect((await call('GET', '')).status).toBe(404);
    expect(readDocuments).not.toHaveBeenCalled();
  });

  test('a second tap while one read runs is refused, so one tap is one paid read', async () => {
    let finish;
    readDocuments.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    expect((await start()).status).toBe(202);
    expect((await start()).status).toBe(409);
    finish(RESULT);
    await until('ready');
    expect(readDocuments).toHaveBeenCalledTimes(1);
    expect((await call('GET', '')).draft).toMatchObject({ status: 'ready', missing: [{ name: 'Per visit' }, { name: 'References' }] });
  });

  test('a bid with more than twenty emailed PDFs can be read', async () => {
    const { email_id } = await mockPg('email_attachments').where({ id: attachmentId }).first();
    const more = await mockPg('email_attachments').insert(Array.from({ length: 24 }, (_, n) => ({ email_id, filename: `a${n}.pdf`, mime_type: 'application/pdf', size_bytes: 10, gmail_attachment_id: `att${n}` }))).returning('id');
    expect((await call('POST', '', { attachment_ids: [attachmentId, ...more.map(({ id }) => id)] })).status).toBe(202);
    await until('ready');
    expect(readDocuments.mock.calls[0][0]).toHaveLength(25);
  });

  const SCOPE = {
    client_name: 'Sample Pines', property_address: '1 Sample Way', homes: 192, buildings: 10, turf_sqft: null, building_sqft: 200000, lot_sqft: null,
    services: [{ service: 'pest', visits_per_year: 12 }, { service: 'termite_bait_monitoring', visits_per_year: null }], other_work: ['Termite pre-treatment'], not_our_work: ['Mowing'],
  };
  const bid = () => mockPg('bid_opportunities').where({ id: bidId }).first();

  test('a finished read starts one quote on the bid: unpriced, not sendable, with staff notes', async () => {
    readDocuments.mockResolvedValue({ ...RESULT, scope: SCOPE });
    await start();
    await until('ready');
    const { estimate_id: quoteId } = await bid();
    const quote = await mockPg('estimates').where({ id: quoteId }).first();
    expect(quote).toMatchObject({ status: 'draft', customer_name: 'Sample Pines', address: '1 Sample Way', category: 'COMMERCIAL' });
    expect([quote.monthly_total, quote.annual_total, quote.onetime_total].every((total) => !Number(total))).toBe(true);
    const data = typeof quote.estimate_data === 'string' ? JSON.parse(quote.estimate_data) : quote.estimate_data;
    expect(data.requiresCustomQuote).toBe(true);
    expect(data.result.recurring.services.map((line) => [line.service, line.requiresManualReview])).toEqual([['commercial_pest', true], ['commercial_termite_bait', true]]);
    expect(data.commercialProspect.openQuestions).toEqual([
      'Station setup is a separate one-time price. Add it to the proposal.', 'Also asked for. Add it by hand: Termite pre-treatment.', 'They also ask for work we do not do: Mowing.',
    ]);
    await start();
    await until('ready');
    expect((await bid()).estimate_id).toBe(quoteId);
  });

  test('no quote starts on a decided bid or when none of our programs are asked for', async () => {
    readDocuments.mockResolvedValue({ ...RESULT, scope: { ...SCOPE, services: [] } });
    await start();
    await until('ready');
    expect((await bid()).estimate_id).toBeNull();
    await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'no_bid' });
    readDocuments.mockResolvedValue({ ...RESULT, scope: SCOPE });
    await start();
    await until('ready');
    expect((await bid()).estimate_id).toBeNull();
  });

  test('a quote that cannot be started keeps the paid read', async () => {
    readDocuments.mockResolvedValue({ ...RESULT, scope: { ...SCOPE, property_address: 'x'.repeat(5000) } }); // longer than the quote's column
    await start();
    await until('ready');
    expect((await row()).status).toBe('ready');
    expect((await bid()).estimate_id).toBeNull();
  });

  test('a read that a newer one replaced never saves its late answer', async () => {
    let finish;
    readDocuments.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await start();
    while (!finish || !readDocuments.mock.calls.length) await new Promise((r) => { setTimeout(r, 10); });
    await mockPg('bid_drafts').where({ bid_id: bidId }).update({ started_at: new Date(Date.now() - 3600000) });
    expect((await call('GET', '')).draft).toMatchObject({ status: 'failed', error: expect.stringContaining('stopped') });
    expect((await start()).status).toBe(202);
    const second = await until('ready');
    finish({ ...RESULT, requirements: [] });
    await new Promise((r) => { setTimeout(r, 60); });
    expect(await row()).toMatchObject({ read_id: second.read_id, result: { requirements: [{ id: 'price:per-visit' }, { id: 'reference' }] } });
  });

  test('a failed read shows its reason and keeps the last draft and what was typed', async () => {
    await start();
    const { read_id: readId } = await until('ready');
    await call('PATCH', '/answer', { read_id: readId, item_id: 'price:per-visit', value: '$90' });
    readDocuments.mockRejectedValue(new DraftReadError('These files have 300 pages.'));
    await start();
    await until('failed');
    expect((await call('GET', '')).draft).toMatchObject({ error: 'These files have 300 pages.', answers: [{ value: '$90' }] });
  });

  describe('Approve', () => {
    const PRICED = { ...RESULT, requirements: [RESULT.requirements[0]] };
    let readId;
    const type = (value) => call('PATCH', '/answer', { read_id: readId, item_id: 'price:per-visit', value });
    const now = async () => (await call('GET', '')).draft.packet;
    const approve = async (packet) => call('POST', '/approve', { packet: packet || (await now()).id });
    beforeEach(async () => { readDocuments.mockResolvedValue(PRICED); await start(); ({ read_id: readId } = await until('ready')); });

    test('is refused while something is missing, for a packet that changed, and on a decided bid', async () => {
      expect((await approve()).status).toBe(409);
      await type('$90');
      const seen = (await now()).id;
      await type('$95');
      expect((await approve(seen)).status).toBe(409);
      expect((await approve('nope')).status).toBe(400);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'no_bid' });
      expect((await approve()).status).toBe(409);
      expect((await row()).approved_packet).toBeNull();
    });

    test('holds until an answer changes, an addendum arrives or the files are read again', async () => {
      await type('$90');
      expect((await approve()).draft.packet.approved).toBe(true);
      await type('$95');
      expect((await now()).approved).toBe(false);
      await approve();
      const { first_email_id: emailId } = await mockPg('bid_opportunities').where({ id: bidId }).first();
      await mockPg('email_attachments').insert({ email_id: emailId, filename: 'addendum.pdf', mime_type: 'application/pdf', size_bytes: 9, gmail_attachment_id: 'att2' });
      expect((await now()).approved).toBe(false);
      await approve();
      expect((await now()).approved).toBe(true);
      let finish;
      readDocuments.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      await start();
      expect((await approve()).status).toBe(409);
      finish(PRICED);
      await until('ready');
      expect((await now()).approved).toBe(false);
    });

    test('the packet is a PDF no one may keep a copy of, and it is gone while the gate is off', async () => {
      const get = () => fetch(`${base}/${bidId}/draft/packet`);
      const res = await get();
      expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, 'application/pdf', 'private, no-store']);
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
      delete process.env.GATE_BID_DRAFT;
      expect((await get()).status).toBe(404);
      expect((await approve('a'.repeat(64))).status).toBe(404);
    });
  });

  test('an answer is refused when it is a tax ID, belongs to the kit, or was typed on an older draft', async () => {
    await start();
    const { read_id: readId } = await until('ready');
    const save = (over) => call('PATCH', '/answer', { read_id: readId, item_id: 'price:per-visit', value: '$90', ...over });
    expect((await save({ value: 'EIN 12-3456789' })).status).toBe(400);
    expect((await save({ item_id: 'reference', value: 'Done' })).status).toBe(400);
    expect((await save({ read_id: randomUUID() })).status).toBe(409);
    expect((await save()).draft.answers).toMatchObject([{ value: '$90', source: 'typed' }]);
    expect((await save({ value: '' })).draft.answers).toEqual([]);
  });

  test('a re-read that stopped for good does not lock the last draft: its answers can still be saved', async () => {
    await start();
    await until('ready');
    const readId = randomUUID();
    await mockPg('bid_drafts').where({ bid_id: bidId }).update({ status: 'reading', read_id: readId, started_at: new Date() });
    const save = () => call('PATCH', '/answer', { read_id: readId, item_id: 'price:per-visit', value: '$90' });
    expect((await save()).status).toBe(409);
    await mockPg('bid_drafts').where({ bid_id: bidId }).update({ started_at: new Date(Date.now() - 3600000) });
    expect((await save()).draft).toMatchObject({ status: 'failed', answers: [{ value: '$90' }] });
  });

  test('a revised file with the same name and size is listed beside the first one', async () => {
    const { email_id: emailId } = await mockPg('email_attachments').where({ id: attachmentId }).first();
    await mockPg('email_attachments').insert({ email_id: emailId, filename: 'rfq.pdf', mime_type: 'application/pdf', size_bytes: 10, gmail_attachment_id: 'att-2' });
    expect((await call('GET', '')).draft.files.map((file) => file.name)).toEqual(['rfq.pdf', 'rfq.pdf']);
  });

  test('a file that is not on this bid is refused', async () => {
    expect((await call('POST', '', { attachment_ids: [randomUUID()] })).status).toBe(409);
    expect((await call('POST', '', {})).status).toBe(400);
  });

  test('the migration goes down and up twice', async () => {
    await migration.down(mockPg); await migration.down(mockPg);
    expect(await mockPg.schema.hasTable('bid_drafts')).toBe(false);
    await migration.up(mockPg); await migration.up(mockPg);
    expect(await mockPg.schema.hasTable('bid_drafts')).toBe(true);
    await approvalMigration.up(mockPg); await approvalMigration.up(mockPg);
    expect(await mockPg.schema.hasColumn('bid_drafts', 'approved_packet')).toBe(true);
    await approvalMigration.down(mockPg); await approvalMigration.down(mockPg);
    expect(await mockPg.schema.hasColumn('bid_drafts', 'approved_packet')).toBe(false);
  });
});
