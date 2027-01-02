// Bid Desk through PostgreSQL: the migration (up, down, up), filing and grouping, the addendum rule,
// the 15-minute job and its watermark, reminders, the backfill, the manual mark and the admin routes' writes.
// Every write runs in a transaction that is rolled back. Synthetic senders, projects and addresses only.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(),
}));
jest.mock('../services/admin-alert-episodes', () => ({
  ...jest.requireActual('../services/admin-alert-episodes'),
  raiseAdminAlertWithReopen: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { req.techRole = 'admin'; req.technicianId = 'actor-1'; next(); },
  requireAdmin: (req, res, next) => next(),
}));

const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261022090000_bid_desk');
const retryMigration = require('../models/migrations/20261022100000_bid_desk_alert_retry_and_cursor_index');
const checklistMigration = require('../models/migrations/20261023130000_bid_desk_checklist');
const draftMigration = require('../models/migrations/20261230020000_bid_drafts');
const service = require('../services/bid-desk');
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
const { raiseAdminAlertWithReopen } = require('../services/admin-alert-episodes');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;
let server;
let baseUrl;

const NOW = new Date('2026-10-01T14:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const BC_BODY = (project = 'Sample Ridge Residences', due = 'October 20, 2026') => [
  `Fixture Build Co has invited you to bid on ${project}: Pest Control`,
  'Location: 100 Fixture Way, Sampleville, FL 34000',
  'Job Walk: October 8, 2026',
  `Bid Due: ${due}`,
  'Lead: Pat Sample | pat.sample@fixture-gc.example',
].join('\n');

describeDb('Bid Desk (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/bid-desk', require('../routes/admin-bid-desk'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    mockPg = await database.transaction();
    raiseAdminAlert.mockReset();
    raiseAdminAlert.mockImplementation(async (_category, spec) => { composeAdminAlert(spec); return { id: randomUUID(), deduped: false }; });
    raiseAdminAlertWithReopen.mockReset();
    raiseAdminAlertWithReopen.mockImplementation(async () => ({ id: randomUUID(), deduped: false, rang: true }));
  });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    if (database) await database.destroy();
  });

  // ---- fixtures ----
  async function storeEmail(over = {}) {
    const id = over.id || randomUUID();
    await mockPg('emails').insert({
      id, gmail_id: `g-${id}`, gmail_thread_id: `t-${id}`, from_address: 'invites@buildingconnected.com', from_name: 'Fixture Build Co via BuildingConnected',
      subject: 'Fixture Build Co has invited you to bid on Sample Ridge Residences', body_text: BC_BODY(), received_at: new Date(NOW.getTime() - 60000), ...over,
      // The job's cursor is the INSERT time. Unless a test says otherwise, a row is stored when it was received.
      created_at: over.created_at || over.received_at || new Date(NOW.getTime() - 60000),
      // Already classified by the sync unless a test says otherwise (an unclassified row is held; see "settle").
      classification: over.classification !== undefined ? over.classification : 'other',
      // Gmail's stored Authentication-Results: aligned DKIM for the sender's own domain unless a test says otherwise.
      authentication_results: over.authentication_results !== undefined ? over.authentication_results
        : `mx.google.com; dkim=pass header.i=@${String(over.from_address || 'invites@buildingconnected.com').split('@')[1]}`,
    });
    return mockPg('emails').where({ id }).first();
  }
  const bidRow = (id) => mockPg('bid_opportunities').where({ id }).first();
  const links = (bidId) => mockPg('bid_opportunity_emails').where({ bid_id: bidId }).orderBy('received_at');
  // Every ring, from either path (reminders go through the shared reopen helper), as [category, spec, opts].
  const rung = (kind) => [
    ...raiseAdminAlert.mock.calls,
    ...raiseAdminAlertWithReopen.mock.calls.map(([category, , , opts]) => [category, null, opts]),
  ].filter(([, , opts]) => opts.dedupeKey.startsWith(`bid-desk:${kind}:`));
  const version = async (id) => (await call('GET', `/${id}`)).body.bid.updated_at;
  const call = async (method, url, body) => {
    const res = await fetch(`${baseUrl}/api/admin/bid-desk${url}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  test('the migrations are reversible', async () => {
    // The draft and checklist tables reference bid_opportunities, so they go first and come back last.
    await draftMigration.down(mockPg);
    await checklistMigration.down(mockPg);
    await retryMigration.down(mockPg);
    expect(await mockPg.schema.hasColumn('bid_opportunity_emails', 'alert_kind')).toBe(false);
    await migration.down(mockPg);
    expect(await mockPg.schema.hasTable('bid_opportunities')).toBe(false);
    await migration.up(mockPg);
    await retryMigration.up(mockPg);
    await checklistMigration.up(mockPg);
    await draftMigration.up(mockPg);
    expect(await mockPg.schema.hasTable('bid_opportunities')).toBe(true);
    expect(await mockPg.schema.hasColumn('bid_opportunity_emails', 'alert_kind')).toBe(true);
    await expect(mockPg('bid_opportunities').insert({ source: 'carrier_pigeon' })).rejects.toThrow(/source_check/);
  });

  describe('filing', () => {
    test('a city\'s addenda and reminder, each in its own thread, join the one open bid by its number', async () => {
      const cityMail = (over) => storeEmail({
        from_address: 'buyer@samplecity.gov', from_name: 'City Buyer', subject: 'PR31-04 Mole Cricket Application',
        body_text: 'Attached you will find a Request for Quotes for Mole Cricket Application (PR31-04).',
        authentication_results: 'mx.google.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=samplecity.gov', ...over,
      });
      const first = await service.ingestEmail(await cityMail());
      expect(first).toMatchObject({ created: true, kind: 'invite' });
      for (const [subject, kind] of [['Reminder: PR31-04 Mole Cricket Application', 'reminder'], ['Addendum #1 - PR31-04 Mole Cricket Application', 'addendum']]) {
        expect(await service.ingestEmail(await cityMail({ subject }))).toMatchObject({ created: false, bidId: first.bidId, kind });
      }
      // One that asks for nothing still joins, and one for a number we never filed is not a bid.
      const plain = { body_text: 'Responses are due tomorrow at 2 p.m.' };
      expect(await service.ingestEmail(await cityMail({ ...plain, subject: 'Reminder: PR31-04 Mole Cricket Application' }))).toMatchObject({ created: false, bidId: first.bidId, kind: 'reminder' });
      expect(await service.ingestEmail(await cityMail({ ...plain, subject: 'Reminder: PR31-99 Mole Cricket Application' }))).toEqual({ skipped: 'not_bid' });
      expect(await links(first.bidId)).toHaveLength(4);
      expect(await bidRow(first.bidId)).toMatchObject({ solicitation_number: 'PR 31-04', source: 'gov_email', due_at: null });
      expect(await service.ingestEmail(await cityMail({ subject: 'PR31-05 Turf Fertilization' }))).toMatchObject({ created: true });
      const forged = await cityMail({ subject: 'Addendum #2 - PR31-04 Mole Cricket Application', authentication_results: 'mx.google.com; dmarc=fail header.from=samplecity.gov' });
      expect((await service.ingestEmail(forged)).bidId).not.toBe(first.bidId);
    });

    test('a template invite files one bid with its fields, a confirmed date and the line it came from', async () => {
      const email = await storeEmail();
      const out = await service.ingestEmail(email);
      expect(out).toMatchObject({ created: true, kind: 'invite' });
      const bid = await bidRow(out.bidId);
      expect(bid).toMatchObject({
        source: 'buildingconnected', status: 'new', historical: false, due_confirmed: true, needs_date_confirmation: false,
        gc_or_agency: 'Fixture Build Co', project_title: 'Sample Ridge Residences', package_name: 'Pest Control', buyer_email: 'pat.sample@fixture-gc.example',
        due_source_line: 'Bid Due: October 20, 2026', first_email_id: email.id, gmail_thread_id: email.gmail_thread_id,
      });
      expect(bid.due_at.toISOString()).toBe('2026-10-21T03:59:00.000Z');
      expect(bid.notified_at).not.toBeNull();
      expect(rung('new')).toHaveLength(1);
      expect(rung('new')[0][2]).toMatchObject({ bell: true, dedupeKey: `bid-desk:new:${bid.id}` });
    });

    test('filing the same email again changes nothing and rings nothing', async () => {
      const email = await storeEmail();
      await service.ingestEmail(email);
      expect(await service.ingestEmail(email)).toEqual({ skipped: 'already_filed' });
      expect(await mockPg('bid_opportunities').count('* as n').first()).toMatchObject({ n: '1' });
      expect(rung('new')).toHaveLength(1);
    });

    test('a non-bid email files nothing', async () => {
      const email = await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', body_text: 'Bid Due: October 20, 2026' });
      expect(await service.ingestEmail(email)).toEqual({ skipped: 'not_bid' });
      expect(await mockPg('bid_opportunities').count('* as n').first()).toMatchObject({ n: '0' });
    });

    test('an email in the same thread, or from the same sender org about the same project, joins the bid', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      const sameThread = await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Reminder: Sample Ridge Residences', body_text: 'See the portal.', received_at: new Date(NOW.getTime() - 50000) });
      const sameProject = await storeEmail({ subject: 'Fixture Build Co has invited you to bid on Sample Ridge Residences', received_at: new Date(NOW.getTime() - 40000) });
      const other = await storeEmail({ body_text: BC_BODY('Other Fixture Plaza'), received_at: new Date(NOW.getTime() - 30000) });
      expect(await service.ingestEmail(sameThread)).toMatchObject({ bidId, created: false, kind: 'reminder' });
      expect(await service.ingestEmail(sameProject)).toMatchObject({ bidId, created: false });
      expect((await service.ingestEmail(other)).bidId).not.toBe(bidId);
      expect((await links(bidId)).map((l) => l.kind)).toEqual(['invite', 'reminder', 'invite']);
    });
  });

  describe('addendum rule', () => {
    test('a later message naming the same day keeps the hour the operator typed; another day still flags', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const typed = new Date('2026-10-20T18:00:00.000Z'); // 2:00 PM ET
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: typed, due_confirmed: true });
      await service.ingestEmail(await storeEmail());
      expect(await bidRow(bidId)).toMatchObject({ due_at: typed, needs_date_confirmation: false });
      expect(rung('addendum')).toHaveLength(0);
      await service.ingestEmail(await storeEmail({ body_text: BC_BODY('Sample Ridge Residences', 'October 27, 2026') }));
      expect(await bidRow(bidId)).toMatchObject({ due_at: typed, needs_date_confirmation: true });
      expect(rung('addendum')).toHaveLength(1);
    });

    test('an addendum never overwrites a confirmed date, flags it, and rings once', async () => {
      const { bidId, } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: true });
      const before = await bidRow(bidId);
      const addendum = await storeEmail({
        gmail_thread_id: before.gmail_thread_id, subject: 'Addendum 1: Sample Ridge Residences',
        body_text: BC_BODY('Sample Ridge Residences', 'October 27, 2026'), received_at: new Date(NOW.getTime() - 30000),
      });
      expect(await service.ingestEmail(addendum)).toMatchObject({ bidId, created: false, kind: 'addendum' });
      const after = await bidRow(bidId);
      expect(after.due_at.toISOString()).toBe(before.due_at.toISOString());
      expect(after.due_source_line).toBe('Bid Due: October 20, 2026');
      expect(after).toMatchObject({ due_confirmed: true, needs_date_confirmation: true });
      expect(rung('addendum')).toHaveLength(1);
      expect(await service.ingestEmail(addendum)).toEqual({ skipped: 'already_filed' });
      expect(rung('addendum')).toHaveLength(1);
    });

    test('an addendum fills a missing date but leaves it unconfirmed; a decided bid is not rung', async () => {
      const first = await storeEmail({ body_text: 'Please see the portal.' });
      const { bidId } = await service.ingestEmail(first);
      expect((await bidRow(bidId)).due_at).toBeNull();
      const addendum = await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', body_text: BC_BODY(), received_at: new Date(NOW.getTime() - 30000) });
      await service.ingestEmail(addendum);
      expect(await bidRow(bidId)).toMatchObject({ due_confirmed: false, needs_date_confirmation: true, due_source_line: 'Bid Due: October 20, 2026' });
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'no_bid' });
      const second = await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 2', body_text: 'x', received_at: new Date(NOW.getTime() - 20000) });
      await service.ingestEmail(second);
      expect(rung('addendum')).toHaveLength(1);
    });
  });

  describe('historical rows', () => {
    test('a historical bid is listed but never rings, and an addendum on it never rings', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first, { historical: true });
      expect(await bidRow(bidId)).toMatchObject({ historical: true, notified_at: null });
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', received_at: new Date(NOW.getTime() - 30000) }), { historical: true });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('the backfill dry-run counts and writes nothing; the real run files historical rows, oldest first, without a bell', async () => {
      await storeEmail({ received_at: new Date(NOW.getTime() - 100 * DAY) });
      await storeEmail({ received_at: new Date(NOW.getTime() - 400 * DAY), body_text: BC_BODY('Too Old Plaza') });
      await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', received_at: new Date(NOW.getTime() - 10 * DAY) });
      const dry = await service.runBackfill({ days: 180, dryRun: true, now: NOW });
      expect(dry).toMatchObject({ matched: 1, created: 0 });
      expect(await mockPg('bid_opportunities').count('* as n').first()).toMatchObject({ n: '0' });
      const real = await service.runBackfill({ days: 180, dryRun: false, now: NOW });
      expect(real).toMatchObject({ matched: 1, created: 1, failed: 0 });
      expect(await mockPg('bid_opportunities').where({ historical: true }).count('* as n').first()).toMatchObject({ n: '1' });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect(await service.runBackfill({ days: 180, dryRun: false, now: NOW })).toMatchObject({ created: 0, attached: 0 });
    });
  });

  describe('the 15-minute job', () => {
    test('files new mail once, advances the watermark past non-bid mail, and a second tick does nothing', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      const bidMail = await storeEmail({ received_at: new Date(NOW.getTime() - 20 * 60000) });
      await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', received_at: new Date(NOW.getTime() - 10 * 60000) });
      await storeEmail({ received_at: new Date(NOW.getTime() - 3 * 60 * 60000) }); // before the first-run window
      const first = await service.runBidDeskTick({ now: NOW });
      expect(first).toMatchObject({ read: 2, filed: 1, created: 1, failed: 0 });
      const state = JSON.parse((await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).first()).value);
      expect(new Date(state.at).getTime()).toBe(new Date(NOW.getTime() - 10 * 60000).getTime());
      expect(rung('new')).toHaveLength(1);
      const second = await service.runBidDeskTick({ now: NOW });
      expect(second).toMatchObject({ read: 0, filed: 0 });
      expect(rung('new')).toHaveLength(1);
      expect((await mockPg('bid_opportunities').first()).first_email_id).toBe(bidMail.id);
    });

    test('a failing email blocks the batch for two ticks, then is skipped', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ received_at: new Date(NOW.getTime() - 20 * 60000) });
      // Filing itself fails (a trigger inside this test's rolled-back transaction).
      await mockPg.raw("CREATE FUNCTION pg_temp.bid_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'filing down'; END $$");
      await mockPg.raw('CREATE TRIGGER bid_fail BEFORE INSERT ON bid_opportunities FOR EACH ROW EXECUTE FUNCTION pg_temp.bid_fail()');
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ failed: 1 });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ failed: 1 });
      expect(await mockPg('bid_opportunities').count('* as n').first()).toMatchObject({ n: '0' });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ failed: 1 });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ read: 0 });
    });

    test('a bell outage never loses the bid: it is filed, the bell is owed, and a later tick rings it once', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ received_at: new Date(NOW.getTime() - 20 * 60000) });
      raiseAdminAlert.mockRejectedValue(new Error('bell down'));
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ filed: 1, created: 1, failed: 0, owedAlerts: 0 });
      const bid = await mockPg('bid_opportunities').first();
      expect(bid.notified_at).toBeNull();
      expect(await mockPg('bid_opportunity_emails').where({ bid_id: bid.id }).first()).toMatchObject({ alert_kind: 'new', alerted_at: null });
      raiseAdminAlert.mockReset();
      raiseAdminAlert.mockImplementation(async (_category, spec) => { composeAdminAlert(spec); return { id: randomUUID(), deduped: false }; });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ owedAlerts: 1 });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ owedAlerts: 0 });
      expect(rung('new')).toHaveLength(1);
      expect((await bidRow(bid.id)).notified_at).not.toBeNull();
    });

    test('an owed addendum bell after the date was confirmed is dropped without ringing', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      raiseAdminAlert.mockRejectedValue(new Error('bell down'));
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', received_at: new Date(NOW.getTime() - 30000) }));
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: true, needs_date_confirmation: false });
      raiseAdminAlert.mockReset();
      expect(await service.deliverOwedAlerts()).toBe(0);
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('an owed bell on a bid decided meanwhile is dropped without ringing', async () => {
      raiseAdminAlert.mockRejectedValue(new Error('bell down'));
      const { bidId } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'no_bid' });
      raiseAdminAlert.mockReset();
      expect(await service.deliverOwedAlerts()).toBe(0);
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect((await mockPg('bid_opportunity_emails').where({ bid_id: bidId }).first()).alerted_at).not.toBeNull();
    });

    test('mail the sync stored as spam never becomes a bid', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ classification: 'spam', subject: 'RFP: urgent', received_at: new Date(NOW.getTime() - 20 * 60000) });
      await storeEmail({ label_ids: JSON.stringify(['SPAM']), subject: 'Invitation to bid', received_at: new Date(NOW.getTime() - 15 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ filed: 0, created: 0 });
      expect(await service.ingestEmail(await storeEmail({ classification: 'spam' }))).toEqual({ skipped: 'spam' });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('a signed Blue Book invite in Gmail Spam is filed and rings; forged or blocked ones are not', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      const bluebook = (over = {}) => storeEmail({
        from_address: 'FixtureBuild.oneteam.build@bbbid.thebluebook.com', from_name: 'Fixture Build via The Blue Book',
        subject: 'Invitation to Bid', label_ids: JSON.stringify(['UNREAD', 'SPAM']),
        body_text: [
          'Bid is due by 2:00 PM (Eastern) on October 20, 2026',
          'You\u2019ve been invited to bid on a - Gas Station Project in Sampleton, FL.',
          'We are looking for', 'Pest Control--Exterminating.',
          "Fixture Build Co. is sharing this project opportunity with you through The Blue Book Network's ONETEAM.",
        ].join('\n'),
        ...over,
      });
      // Not signed by the Blue Book domain: Gmail's SPAM label holds.
      await bluebook({ authentication_results: 'mx.google.com; dkim=fail header.i=@bbbid.thebluebook.com; spf=softfail smtp.mailfrom=x@elsewhere.example', received_at: new Date(NOW.getTime() - 25 * 60000) });
      // A sender-typed MAIL FROM that fakes a DKIM pass fools only the loose reader (GATE_EMAIL_AUTH_STRICT is off
      // here): it never passes Gmail Spam.
      await bluebook({
        authentication_results: 'mx.google.com; dkim=none; spf=pass (google.com: domain of "x dkim=pass header.d=bbbid.thebluebook.com y"@evil.example designates 192.0.2.1 as permitted sender) smtp.mailfrom="x dkim=pass header.d=bbbid.thebluebook.com y"@evil.example',
        received_at: new Date(NOW.getTime() - 22 * 60000),
      });
      // Our own spam classification (a blocked sender) holds even when signed.
      await bluebook({ classification: 'spam', received_at: new Date(NOW.getTime() - 20 * 60000) });
      // Any other sender in Gmail Spam still holds.
      await storeEmail({ label_ids: JSON.stringify(['SPAM']), subject: 'Invitation to bid', received_at: new Date(NOW.getTime() - 18 * 60000) });
      const signed = await bluebook({ received_at: new Date(NOW.getTime() - 15 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ filed: 1, created: 1 });
      const link = await mockPg('bid_opportunity_emails').where({ email_id: signed.id }).first();
      expect(await bidRow(link.bid_id)).toMatchObject({
        source: 'bluebook', gc_or_agency: 'Fixture Build Co.', project_title: 'Gas Station Project in Sampleton, FL',
        package_name: 'Pest Control--Exterminating', location: 'Sampleton, FL', due_confirmed: true,
        due_source_line: 'Bid is due by 2:00 PM (Eastern) on October 20, 2026',
      });
      expect((await bidRow(link.bid_id)).due_at.toISOString()).toBe('2026-10-20T18:00:00.000Z');
      expect(rung('new')).toHaveLength(1);
    });
  });

  describe('reminders', () => {
    async function confirmedBid(dueInDays, over = {}) {
      const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + dueInDays * DAY), due_confirmed: true, ...over });
      raiseAdminAlert.mockClear();
      return bidId;
    }

    test('7 days then 2 days, each exactly once; the stamps are written', async () => {
      const id = await confirmedBid(6.5);
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      expect(await service.sendDueReminders({ now: NOW })).toBe(0);
      expect(rung('remind')).toHaveLength(1);
      const due = (await bidRow(id)).due_at.toISOString();
      expect(rung('remind')[0][2].dedupeKey).toBe(`bid-desk:remind:${id}:7d:${due}`);
      const later = new Date(NOW.getTime() + 5 * DAY);
      expect(await service.sendDueReminders({ now: later })).toBe(1);
      expect(await service.sendDueReminders({ now: later })).toBe(0);
      expect(rung('remind').map((c) => c[2].dedupeKey)).toEqual([`bid-desk:remind:${id}:7d:${due}`, `bid-desk:remind:${id}:2d:${due}`]);
      expect(await bidRow(id)).toMatchObject({ reminder_7d_sent_at: expect.any(Date), reminder_2d_sent_at: expect.any(Date) });
    });

    test('an unconfirmed date, a historical bid and a decided bid never remind', async () => {
      await confirmedBid(1, { due_confirmed: false });
      await confirmedBid(1, { historical: true });
      await confirmedBid(1, { status: 'no_bid' });
      await confirmedBid(1, { status: 'submitted' });
      await confirmedBid(20);
      expect(await service.sendDueReminders({ now: NOW })).toBe(0);
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('a bid first seen inside 2 days gets one 2-day reminder and never a late 7-day one', async () => {
      const id = await confirmedBid(1);
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      expect(rung('remind')[0][2].dedupeKey).toBe(`bid-desk:remind:${id}:2d:${(await bidRow(id)).due_at.toISOString()}`);
      expect(await bidRow(id)).toMatchObject({ reminder_7d_sent_at: expect.any(Date), reminder_2d_sent_at: expect.any(Date) });
    });
  });

  describe('review fixes', () => {
    test('an older message stored after the cursor passed it is still filed (the cursor is the insert time)', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', received_at: new Date(NOW.getTime() - 5 * 60000) });
      await service.runBidDeskTick({ now: NOW });
      // Received two hours ago, stored by a sync retry only now.
      const late = await storeEmail({ received_at: new Date(NOW.getTime() - 2 * 60 * 60000), created_at: new Date(NOW.getTime() - 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ filed: 1, created: 1 });
      expect((await mockPg('bid_opportunities').first()).first_email_id).toBe(late.id);
    });

    test('a row that commits behind the cursor inside the recheck window is filed on the next tick', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', created_at: new Date(NOW.getTime() - 5 * 60000), received_at: new Date(NOW.getTime() - 5 * 60000) });
      await service.runBidDeskTick({ now: NOW });
      const behind = await storeEmail({ created_at: new Date(NOW.getTime() - 15 * 60000), received_at: new Date(NOW.getTime() - 15 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ read: 0, filed: 1, created: 1 });
      expect((await mockPg('bid_opportunities').first()).first_email_id).toBe(behind.id);
    });

    test('a changed due date gets its own reminders', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + 6 * DAY), due_confirmed: true });
      raiseAdminAlert.mockClear();
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      // The operator moves the date (the PATCH clears both stamps).
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + 5 * DAY), reminder_7d_sent_at: null, reminder_2d_sent_at: null });
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      const keys = rung('remind').map((c) => c[2].dedupeKey);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
    });

    test('current mail on a bid the backfill filed as history makes it live, with its bell', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first, { historical: true });
      raiseAdminAlert.mockClear();
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 2', received_at: new Date(NOW.getTime() - 30000) }));
      expect(await bidRow(bidId)).toMatchObject({ historical: false, needs_date_confirmation: true });
      expect(rung('addendum')).toHaveLength(1);
      expect(rung('addendum')[0][2].dedupeKey.startsWith(`bid-desk:addendum:${bidId}:`)).toBe(true);
    });

    test('a decided bid does not swallow a new solicitation with the same project and package', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'lost' });
      const again = await service.ingestEmail(await storeEmail());
      expect(again.created).toBe(true);
      expect(again.bidId).not.toBe(bidId);
    });

    test('a county addendum in a new thread joins the bid it names, even after it was declined, and rings nothing', async () => {
      // Charlotte County sends every addendum in its own thread; the notice template gives them one key.
      // Its stored header as delivered: broken DKIM, SPF naming the bounce address only in a quoted string, DMARC pass.
      const ccEmail = (subjectNumber, threadId) => storeEmail({
        from_address: 'bcc-purchasing@charlottecountyfl.gov', from_name: 'Charlotte County Purchasing', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=permerror (no key for signature) header.i=@charlottecountyfl.gov header.s=s1; spf=pass (google.com: domain of bounces+1-2@em1.charlottecountyfl.gov designates 192.0.2.1 as permitted sender) smtp.mailfrom="bounces+1-2@em1.charlottecountyfl.gov"; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=charlottecountyfl.gov',
        subject: `Charlotte County Purchasing Addendum Notification for Bid ${subjectNumber}`, body_text: [
          'Charlotte County Purchasing Division', '100 Sample Circle, Suite 1 Sampleport, FL 33948 941-555-0100',
          `Addendum Notification for Bid ${subjectNumber}`,
          `An addendum has been added to Charlotte County Purchasing Request for Bid: 20260601 - Sample Park Grounds Maintenance`,
        ].join('\n'),
      });
      const first = await service.ingestEmail(await ccEmail('26-601', 't-cc-1'));
      expect(first.created).toBe(true);
      expect(await bidRow(first.bidId)).toMatchObject({ solicitation_number: '26-601', group_key: expect.stringContaining('|26 601') });
      const second = await service.ingestEmail(await ccEmail('26-601', 't-cc-2'));
      expect(second).toMatchObject({ created: false, bidId: first.bidId });
      await mockPg('bid_opportunities').where({ id: first.bidId }).update({ status: 'no_bid' });
      raiseAdminAlert.mockClear();
      const third = await service.ingestEmail(await ccEmail('26-601', 't-cc-3'));
      expect(third).toMatchObject({ created: false, bidId: first.bidId, kind: 'addendum' });
      expect(await links(first.bidId)).toHaveLength(3);
      expect(await bidRow(first.bidId)).toMatchObject({ status: 'no_bid' });
      expect(rung('new')).toHaveLength(0);
      expect(rung('addendum')).toHaveLength(0);
    });

    test('a repeat MFMP notice joins its bid in a new thread and after a decision; the day-only Close Date waits for the operator', async () => {
      // MFMP sends each notice as its own Gmail thread. Its stored header as delivered: DKIM and DMARC pass for dms.myflorida.com.
      const mfmpEmail = (threadId, receivedAt) => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId, received_at: receivedAt,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; spf=pass smtp.mailfrom=bounce@mail.dms.myflorida.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: 'Advertisement Posted - ITB-17200', body_text: [
          ' A bid advertisement was posted to the MyFloridaMarketPlace (MFMP) Vendor Information Portal (VIP).',
          ' Organization: Sample Water Management District', ' Advertisement Number: ITB-17200 ', ' Agency Advertisement Number: ITB 99Z-001',
          ' Advertisement Type: Invitation to Bid', ' Title: ITB 99Z-001 Sample Site Preparation and Weed Control',
          ' Open Date: Oct 20, 2026', ' Close Date: Oct 29, 2026', ' Agency Contact: Casey Sample', ' Phone: (555) 010-0100',
          ' Address: 1 Fixture Agency Way', ' Email: casey.sample@fixture-agency.example',
        ].join('\n'),
      });
      const first = await service.ingestEmail(await mfmpEmail('t-mfmp-1', new Date(NOW.getTime() - 3 * DAY)));
      expect(first.created).toBe(true);
      expect(await bidRow(first.bidId)).toMatchObject({
        source: 'gov_email', gc_or_agency: 'Sample Water Management District', project_title: 'ITB 99Z-001 Sample Site Preparation and Weed Control',
        solicitation_number: 'ITB-17200', location: null, due_confirmed: false, due_source_line: 'Close Date: Oct 29, 2026',
      });
      expect((await bidRow(first.bidId)).due_at.toISOString()).toBe('2026-10-30T03:59:00.000Z');
      const second = await service.ingestEmail(await mfmpEmail('t-mfmp-2', new Date(NOW.getTime() - 60000)));
      expect(second).toMatchObject({ created: false, bidId: first.bidId });
      expect(await mockPg('bid_opportunities').where({ solicitation_number: 'ITB-17200' })).toHaveLength(1);
      expect(await links(first.bidId)).toHaveLength(2);
      // Declined, then the state sends the advertisement again: it joins the declined bid and rings nothing.
      await mockPg('bid_opportunities').where({ id: first.bidId }).update({ status: 'no_bid' });
      raiseAdminAlert.mockClear();
      const third = await service.ingestEmail(await mfmpEmail('t-mfmp-3', new Date(NOW.getTime() - 30000)));
      expect(third).toMatchObject({ created: false, bidId: first.bidId });
      expect(await mockPg('bid_opportunities').where({ solicitation_number: 'ITB-17200' })).toHaveLength(1);
      expect(await links(first.bidId)).toHaveLength(3);
      expect(await bidRow(first.bidId)).toMatchObject({ status: 'no_bid' });
      expect(rung('new')).toHaveLength(0);
    });

    test('a repeat MFMP notice for the same day keeps an operator-confirmed hour; another day is flagged', async () => {
      const notice = (threadId, close) => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: 'Advertisement Posted - ITB-17300', body_text: [
          ' Organization: Sample Water Management District', ' Advertisement Number: ITB-17300', ' Advertisement Type: Invitation to Bid',
          ' Title: Sample Aquatic Weed Control', ` Close Date: ${close}`,
        ].join('\n'),
      });
      const first = await service.ingestEmail(await notice('t-mfmp-day-1', 'Oct 29, 2026'));
      // The operator reads the agency's hour (2:00 PM EDT) and confirms it.
      const twoPm = new Date('2026-10-29T18:00:00Z');
      await mockPg('bid_opportunities').where({ id: first.bidId }).update({ due_at: twoPm, due_confirmed: true });
      raiseAdminAlertWithReopen.mockClear();
      raiseAdminAlert.mockClear();
      const same = await service.ingestEmail(await notice('t-mfmp-day-2', 'Oct 29, 2026'));
      expect(same).toMatchObject({ created: false, bidId: first.bidId });
      const kept = await bidRow(first.bidId);
      expect(kept).toMatchObject({ due_confirmed: true, needs_date_confirmation: false });
      expect(kept.due_at.toISOString()).toBe(twoPm.toISOString());
      expect(rung('addendum')).toHaveLength(0);
      // A Close Date the parser cannot read flags the bid and rings; the confirmed date stays.
      const unread = await service.ingestEmail(await notice('t-mfmp-day-4', 'Oct 30, 2026 2:00 PM'));
      expect(unread).toMatchObject({ created: false, bidId: first.bidId });
      const flagged = await bidRow(first.bidId);
      expect(flagged).toMatchObject({ needs_date_confirmation: true, due_confirmed: true });
      expect(flagged.due_at.toISOString()).toBe(twoPm.toISOString());
      expect(rung('addendum')).toHaveLength(1);
      const moved = await service.ingestEmail(await notice('t-mfmp-day-3', 'Nov 5, 2026'));
      expect(moved).toMatchObject({ created: false, bidId: first.bidId });
      expect(await bidRow(first.bidId)).toMatchObject({ needs_date_confirmation: true });
    });

    test('a bid filed from an MFMP notice before the template (no key) is found by its first repeat, even declined', async () => {
      const legacyNotice = (threadId) => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: 'Advertisement Posted - ITB-17400', body_text: [
          ' Organization: Sample Water Management District', ' Advertisement Number: ITB-17400', ' Advertisement Type: Invitation to Bid',
          ' Title: Sample Right of Way Herbicide', ' Close Date: Oct 29, 2026',
        ].join('\n'),
      });
      const first = await service.ingestEmail(await legacyNotice('t-mfmp-old-1'));
      // As the subject-only rule stored it before this template: no key, no fields, then declined.
      await mockPg('bid_opportunities').where({ id: first.bidId }).update({
        group_key: null, gc_or_agency: null, project_title: null, solicitation_number: null, due_at: null, due_source_line: null, status: 'no_bid',
      });
      raiseAdminAlert.mockClear();
      const repeat = await service.ingestEmail(await legacyNotice('t-mfmp-old-2'));
      expect(repeat).toMatchObject({ created: false, bidId: first.bidId });
      expect(await bidRow(first.bidId)).toMatchObject({ status: 'no_bid', group_key: 'mfmp|itb 17400' });
      expect(await mockPg('bid_opportunities').whereIn('id', mockPg('bid_opportunity_emails').select('bid_id')).where('group_key', 'mfmp|itb 17400')).toHaveLength(1);
      expect(rung('new')).toHaveLength(0);
    });

    test('of two keyless legacy copies of one advertisement, a repeat joins the open one before the declined one', async () => {
      const body = (number) => [
        ' Organization: Sample Water Management District', ` Advertisement Number: ${number}`, ' Advertisement Type: Invitation to Bid',
        ' Title: Sample Canal Weed Control', ' Close Date: Oct 29, 2026',
      ].join('\n');
      const authFor = (domain) => `mx.google.com; dkim=pass header.i=@${domain} header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=${domain}`;
      const legacyNotice = (threadId, number = 'ITB-17500', domain = 'dms.myflorida.com') => storeEmail({
        from_address: `MFMP.NoReply@${domain}`, from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: authFor(domain), subject: `Advertisement Posted - ${number}`, body_text: body(number),
      });
      const blank = { group_key: null, gc_or_agency: null, project_title: null, solicitation_number: null, due_at: null, due_source_line: null };
      // Two rows the subject-only rule filed for one advertisement before this template: the older declined, the newer
      // open. (The newer is filed under another number first, then its stored notice is set to this advertisement.)
      const older = await service.ingestEmail(await legacyNotice('t-mfmp-dup-1'));
      await mockPg('bid_opportunities').where({ id: older.bidId }).update({ ...blank, status: 'no_bid' });
      const newerEmail = await legacyNotice('t-mfmp-dup-2', 'ITB-17599');
      const newer = await service.ingestEmail(newerEmail);
      expect(newer.created).toBe(true);
      await mockPg('emails').where({ id: newerEmail.id }).update({ subject: 'Advertisement Posted - ITB-17500', body_text: body('ITB-17500') });
      await mockPg('bid_opportunities').where({ id: newer.bidId }).update(blank);
      // A repeat even in the declined copy's own Gmail thread joins the open copy: a keyed MFMP notice joins by number only.
      const sameThread = await service.ingestEmail(await legacyNotice('t-mfmp-dup-1'));
      expect(sameThread).toMatchObject({ created: false, bidId: newer.bidId });
      expect(await bidRow(older.bidId)).toMatchObject({ status: 'no_bid', group_key: null });
      // A repeat in a new thread joins the open copy too, from a verified subdomain as well.
      const repeat = await service.ingestEmail(await legacyNotice('t-mfmp-dup-3'));
      expect(repeat).toMatchObject({ created: false, bidId: newer.bidId });
      expect(await bidRow(newer.bidId)).toMatchObject({ status: 'new', group_key: 'mfmp|itb 17500' });
      const sub = await service.ingestEmail(await legacyNotice('t-mfmp-dup-4', 'ITB-17500', 'vip.dms.myflorida.com'));
      expect(sub).toMatchObject({ created: false, bidId: newer.bidId });
    });

    test('a keyless legacy Agency Decision of the same number never takes a real solicitation', async () => {
      const notice = (threadId, type) => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: 'Advertisement Posted - ITB-17700', body_text: [
          ' Organization: Sample Water Management District', ' Advertisement Number: ITB-17700', ` Advertisement Type: ${type}`,
          ' Title: Sample Lake Weed Control', ' Close Date: Oct 29, 2026',
        ].join('\n'),
      });
      // As the old subject rule filed a decision notice: a keyless row, declined. (Filed here as an ITB, then its stored
      // notice is set to the decision.)
      const decisionEmail = await notice('t-mfmp-dec-1', 'Invitation to Bid');
      const decision = await service.ingestEmail(decisionEmail);
      await mockPg('emails').where({ id: decisionEmail.id }).update({ body_text: decisionEmail.body_text.replace('Invitation to Bid', 'Agency Decision') });
      await mockPg('bid_opportunities').where({ id: decision.bidId }).update({ group_key: null, status: 'no_bid' });
      raiseAdminAlert.mockClear();
      const real = await service.ingestEmail(await notice('t-mfmp-dec-2', 'Invitation to Bid'));
      expect(real.created).toBe(true);
      expect(real.bidId).not.toBe(decision.bidId);
      expect(rung('new')).toHaveLength(1);
    });

    test('a real solicitation in the thread of a declined legacy decision notice files as new; a hand-filed decision holds no key', async () => {
      const notice = (threadId, type, number = 'ITB-17800') => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: `Advertisement Posted - ${number}`, body_text: [
          ' Organization: Sample Water Management District', ` Advertisement Number: ${number}`, ` Advertisement Type: ${type}`,
          ' Title: Sample Marsh Weed Control', ' Close Date: Oct 29, 2026',
        ].join('\n'),
      });
      // A decision notice filed by hand: fields, no key. Declined.
      const decided = await service.ingestEmail(await notice('t-mfmp-thr-1', 'Agency Decision'), { manual: true });
      expect(await bidRow(decided.bidId)).toMatchObject({ solicitation_number: 'ITB-17800', group_key: null });
      await mockPg('bid_opportunities').where({ id: decided.bidId }).update({ status: 'no_bid' });
      raiseAdminAlert.mockClear();
      // The real solicitation lands in the same Gmail thread: it is new work, filed with the key, and rings.
      const real = await service.ingestEmail(await notice('t-mfmp-thr-1', 'Invitation to Bid'));
      expect(real.created).toBe(true);
      expect(await bidRow(real.bidId)).toMatchObject({ status: 'new', group_key: 'mfmp|itb 17800' });
      expect(rung('new')).toHaveLength(1);
     // A later keyless follow-up in that thread (no type line, an ITB subject) joins the thread's one open bid.
      const followUp = await service.ingestEmail(await storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: 't-mfmp-thr-1',
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: 'Advertisement Posted - ITB-17800 addendum', body_text: 'An addendum was posted. Log in to VIP to view it.',
      }));
      expect(followUp).toMatchObject({ created: false, bidId: real.bidId });
    });

    test('of two open copies of one advertisement, an older keyless one and a newer keyed one, a repeat joins the older', async () => {
      const body = (number) => [
        ' Organization: Sample Water Management District', ` Advertisement Number: ${number}`, ' Advertisement Type: Invitation to Bid',
        ' Title: Sample Pond Weed Control', ' Close Date: Oct 29, 2026',
      ].join('\n');
      const notice = (threadId, number = 'ITB-17600') => storeEmail({
        from_address: 'MFMP.NoReply@dms.myflorida.com', from_name: 'MFMP Notifications', gmail_thread_id: threadId,
        authentication_results: 'mx.google.com; dkim=pass header.i=@dms.myflorida.com header.s=selector1; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=dms.myflorida.com',
        subject: `Advertisement Posted - ${number}`, body_text: body(number),
      });
      // The older open copy was filed keyless before the template; the newer open copy carries the key.
      const olderEmail = await notice('t-mfmp-open-1', 'ITB-17699');
      const older = await service.ingestEmail(olderEmail);
      await mockPg('emails').where({ id: olderEmail.id }).update({ subject: 'Advertisement Posted - ITB-17600', body_text: body('ITB-17600') });
      // created_at is the transaction's time in this suite, so the older copy's is set apart.
      await mockPg('bid_opportunities').where({ id: older.bidId }).update({
        group_key: null, gc_or_agency: null, project_title: null, solicitation_number: null, created_at: new Date(NOW.getTime() - 5 * DAY),
      });
      const newerEmail = await notice('t-mfmp-open-2', 'ITB-17698');
      const newer = await service.ingestEmail(newerEmail);
      await mockPg('emails').where({ id: newerEmail.id }).update({ subject: 'Advertisement Posted - ITB-17600', body_text: body('ITB-17600') });
      await mockPg('bid_opportunities').where({ id: newer.bidId }).update({ group_key: 'mfmp|itb 17600', solicitation_number: 'ITB-17600' });
      const repeat = await service.ingestEmail(await notice('t-mfmp-open-3'));
      expect(repeat).toMatchObject({ created: false, bidId: older.bidId });
      expect(await bidRow(older.bidId)).toMatchObject({ status: 'new', group_key: 'mfmp|itb 17600' });
    });

    test('an addendum naming no package joins the project\'s one open package bid before a decided bid of the project', async () => {
      const bare = BC_BODY().replace(': Pest Control', '');
      const decided = await service.ingestEmail(await storeEmail({ body_text: bare }));
      await mockPg('bid_opportunities').where({ id: decided.bidId }).update({ status: 'no_bid' });
      const open = await service.ingestEmail(await storeEmail());
      expect(open.created).toBe(true);
      raiseAdminAlert.mockClear();
      const addendum = await service.ingestEmail(await storeEmail({ subject: 'Addendum 1 - Sample Ridge Residences', body_text: bare }));
      expect(addendum).toMatchObject({ created: false, bidId: open.bidId, kind: 'addendum' });
      expect(rung('addendum')).toHaveLength(1);
    });

    test('the late pass pages past non-bid mail to a late bid row', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ from_address: 'friend@example.test', subject: 'Lunch?', created_at: new Date(NOW.getTime() - 2 * 60000), received_at: new Date(NOW.getTime() - 2 * 60000) });
      await service.runBidDeskTick({ now: NOW, limit: 2 });
      // Three non-bid rows and then a bid row commit behind the cursor, all inside the recheck window.
      for (let i = 0; i < 3; i += 1) {
        await storeEmail({ from_address: 'friend@example.test', subject: `Note ${i}`, created_at: new Date(NOW.getTime() - (20 - i) * 60000), received_at: new Date(NOW.getTime() - (20 - i) * 60000) });
      }
      const bidMail = await storeEmail({ created_at: new Date(NOW.getTime() - 10 * 60000), received_at: new Date(NOW.getTime() - 10 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW, limit: 2 })).toMatchObject({ created: 1 });
      expect((await mockPg('bid_opportunities').first()).first_email_id).toBe(bidMail.id);
    });

    test('a date waiting on an addendum check gets no reminder until it is confirmed again', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + 6 * DAY), due_confirmed: true, needs_date_confirmation: true });
      raiseAdminAlert.mockClear();
      expect(await service.sendDueReminders({ now: NOW })).toBe(0);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ needs_date_confirmation: false });
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
    });

    test('a very long subject still files (the grouping key is capped)', async () => {
      const subject = `RFP ${'Sample long solicitation title words '.repeat(400)}`;
      const out = await service.ingestEmail(await storeEmail({ from_address: 'buyer@sample-county.example', subject, body_text: 'x' }));
      expect(out.created).toBe(true);
      // Not a provider template: no cross-thread key at all.
      expect((await bidRow(out.bidId)).group_key).toBeNull();
    });

    test('old mail the backfill attaches to a live bid changes no date state', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: true });
      raiseAdminAlert.mockClear();
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', body_text: BC_BODY('Sample Ridge Residences', 'October 30, 2026'), received_at: new Date(NOW.getTime() - 90 * DAY) }), { historical: true });
      expect(await bidRow(bidId)).toMatchObject({ needs_date_confirmation: false, due_confirmed: true, historical: false });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('a date changed and changed back reminds through the shared reopen path under the same key', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
      const dateA = new Date('2026-10-07T14:00:00Z'); // 10:00 ET, 6 days after NOW
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: dateA, due_confirmed: true });
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      expect((await call('PATCH', `/${bidId}`, { due_at: '2026-10-06T10:00', expected_updated_at: await version(bidId) })).status).toBe(200);
      expect((await call('PATCH', `/${bidId}`, { due_at: '2026-10-07T10:00', expected_updated_at: await version(bidId) })).status).toBe(200);
      expect(await service.sendDueReminders({ now: NOW })).toBe(1);
      const keys = raiseAdminAlertWithReopen.mock.calls.map(([, , , opts]) => opts.dedupeKey);
      // The helper reopens an auto-closed episode under the same key; the key is the window plus the date.
      expect(keys).toEqual([`bid-desk:remind:${bidId}:7d:${dateA.toISOString()}`, `bid-desk:remind:${bidId}:7d:${dateA.toISOString()}`]);
    });

    test('a stranger using a GC display name does not attach an addendum to its bid', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail({ from_address: 'bids@fixture-gc.example', from_name: 'Fixture Build Co', subject: 'RFP: Sample Clinic pest control', body_text: 'x' }));
      const spoof = await service.ingestEmail(await storeEmail({ from_address: 'someone@elsewhere.example', from_name: 'Fixture Build Co', subject: 'Addendum: RFP: Sample Clinic pest control', body_text: 'x' }));
      expect(spoof.bidId).not.toBe(bidId);
      expect(await bidRow(bidId)).toMatchObject({ needs_date_confirmation: false });
    });

    test('two generic "Invitation to Bid" emails from one buyer in different threads are two bids', async () => {
      const one = await service.ingestEmail(await storeEmail({ from_address: 'purchasing@samplecity.gov', subject: 'Invitation to Bid', body_text: 'See the portal.' }));
      const two = await service.ingestEmail(await storeEmail({ from_address: 'purchasing@samplecity.gov', subject: 'Invitation to Bid', body_text: 'See the portal.' }));
      expect(two.created).toBe(true);
      expect(two.bidId).not.toBe(one.bidId);
    });

    test('a provider reminder in the thread with a different due date flags the date and rings', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      raiseAdminAlert.mockClear();
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Reminder', body_text: BC_BODY('Sample Ridge Residences', 'October 27, 2026'), received_at: new Date(NOW.getTime() - 30000) }));
      expect(await bidRow(bidId)).toMatchObject({ needs_date_confirmation: true });
      expect(rung('addendum')).toHaveLength(1);
    });

    test('a bid filed from a plain email takes the key of the first template email in its thread', async () => {
      const plain = await storeEmail({ from_address: 'pat.sample@fixture-gc.example', subject: 'RFP: Sample Ridge Residences', body_text: 'x' });
      const { bidId } = await service.ingestEmail(plain);
      expect((await bidRow(bidId)).group_key).toBeNull();
      await service.ingestEmail(await storeEmail({ gmail_thread_id: plain.gmail_thread_id, received_at: new Date(NOW.getTime() - 30000) }));
      expect((await bidRow(bidId)).group_key).toBe('fixture build co|sample ridge residences#pest control');
      // A later template invite in another thread now joins the same bid.
      expect(await service.ingestEmail(await storeEmail({ received_at: new Date(NOW.getTime() - 20000) }))).toMatchObject({ bidId, created: false });
    });

    test('a forged BuildingConnected email (no aligned SPF/DKIM) is not read as a template and joins nothing', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const forged = await service.ingestEmail(await storeEmail({ authentication_results: 'mx.google.com; dkim=fail header.i=@buildingconnected.com; spf=softfail smtp.mailfrom=x@elsewhere.example', subject: 'Addendum 1', received_at: new Date(NOW.getTime() - 30000) }));
      expect(forged.bidId).not.toBe(bidId);
      expect(await bidRow(bidId)).toMatchObject({ needs_date_confirmation: false });
      expect(await bidRow(forged.bidId)).toMatchObject({ source: 'email_subject', gc_or_agency: null, due_at: null, group_key: null });
    });

    test('settle: a row the classifier has not seen yet is held, then filed once it is classified', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      const fresh = await storeEmail({ classification: null, created_at: new Date(NOW.getTime() - 2 * 60000), received_at: new Date(NOW.getTime() - 2 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ created: 0 });
      await mockPg('emails').where({ id: fresh.id }).update({ classification: 'lead_inquiry' });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ created: 1 });
    });

    test('settle: a row the classifier marked spam meanwhile is never filed', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      const fresh = await storeEmail({ classification: null, created_at: new Date(NOW.getTime() - 2 * 60000), received_at: new Date(NOW.getTime() - 2 * 60000) });
      await service.runBidDeskTick({ now: NOW });
      await mockPg('emails').where({ id: fresh.id }).update({ classification: 'spam' });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ created: 0 });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('settle: an unclassified row older than the settle time is filed (a classifier outage does not stop the desk)', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ classification: null, created_at: new Date(NOW.getTime() - 20 * 60000), received_at: new Date(NOW.getTime() - 20 * 60000) });
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ created: 1 });
    });

    test('a backfill run before the first tick leaves recent mail to the live intake, which files it with its bell', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await storeEmail({ created_at: new Date(NOW.getTime() - 3 * DAY), received_at: new Date(NOW.getTime() - 3 * DAY), body_text: BC_BODY('Older Fixture Plaza') });
      const recent = await storeEmail({ created_at: new Date(NOW.getTime() - 30 * 60000), received_at: new Date(NOW.getTime() - 30 * 60000) });
      expect(await service.runBackfill({ days: 180, dryRun: false, now: NOW })).toMatchObject({ created: 1 });
      expect(await mockPg('bid_opportunity_emails').where({ email_id: recent.id }).first()).toBeUndefined();
      expect(await service.runBidDeskTick({ now: NOW })).toMatchObject({ created: 1 });
      const live = await mockPg('bid_opportunities').where({ first_email_id: recent.id }).first();
      expect(live).toMatchObject({ historical: false });
      expect(rung('new')).toHaveLength(1);
    });

    test('the backfill dry run and real run agree on Blue Book mail in Gmail Spam: only the signed one counts', async () => {
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      const at = new Date(NOW.getTime() - 3 * DAY);
      const bluebook = (over) => storeEmail({
        from_address: 'FixtureBuild.oneteam.build@bbbid.thebluebook.com', subject: 'Invitation to Bid',
        label_ids: JSON.stringify(['SPAM']), created_at: at, received_at: at,
        body_text: ['Bid is due by 2:00 PM (Eastern) on October 20, 2026', 'You\u2019ve been invited to bid on a - Gas Station Project in Sampleton, FL.'].join('\n'),
        ...over,
      });
      await bluebook({ authentication_results: 'mx.google.com; dkim=none; spf=pass (google.com: domain of "x dkim=pass header.d=bbbid.thebluebook.com y"@evil.example designates 192.0.2.1 as permitted sender) smtp.mailfrom="x dkim=pass header.d=bbbid.thebluebook.com y"@evil.example' });
      await bluebook({ authentication_results: null, subject: 'Invitation to Bid: unsigned' });
      const signed = await bluebook({});
      expect(await service.runBackfill({ days: 180, dryRun: true, now: NOW })).toMatchObject({ matched: 1, created: 0 });
      expect(await service.runBackfill({ days: 180, dryRun: false, now: NOW })).toMatchObject({ matched: 1, created: 1 });
      expect(await mockPg('bid_opportunities').where({ first_email_id: signed.id }).first()).toMatchObject({ source: 'bluebook', historical: true });
    });

    test('the backfill leaves rows after the cursor id to the live intake, even at the same created_at', async () => {
      const at = new Date(NOW.getTime() - 3 * DAY);
      const a = await storeEmail({ id: '00000000-0000-4000-8000-000000000001', created_at: at, received_at: at, body_text: BC_BODY('Alpha Fixture Plaza') });
      const b = await storeEmail({ id: '00000000-0000-4000-8000-000000000002', created_at: at, received_at: at, body_text: BC_BODY('Beta Fixture Plaza') });
      // The live cursor stopped between the two rows.
      await mockPg('system_settings').where({ key: service.WATERMARK_KEY }).del();
      await mockPg('system_settings').insert({ key: service.WATERMARK_KEY, value: JSON.stringify({ at: (await mockPg.raw('SELECT ?::timestamptz::text AS t', [at])).rows[0].t, id: a.id }), category: 'bid_desk', description: 'test' });
      expect(await service.runBackfill({ days: 180, dryRun: false, now: NOW })).toMatchObject({ created: 1 });
      expect(await mockPg('bid_opportunity_emails').where({ email_id: a.id }).first()).toBeTruthy();
      expect(await mockPg('bid_opportunity_emails').where({ email_id: b.id }).first()).toBeUndefined();
    });

    test('the backfill dry run counts a later email that would join an earlier match by thread', async () => {
      const first = await storeEmail({ created_at: new Date(NOW.getTime() - 3 * DAY), received_at: new Date(NOW.getTime() - 3 * DAY) });
      await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Quick question', body_text: 'Can you make the walk?', created_at: new Date(NOW.getTime() - 2 * DAY), received_at: new Date(NOW.getTime() - 2 * DAY) });
      const dry = await service.runBackfill({ days: 180, dryRun: true, now: NOW });
      const real = await service.runBackfill({ days: 180, dryRun: false, now: NOW });
      expect(dry.matched).toBe(2);
      expect(real).toMatchObject({ matched: 2, created: 1, attached: 1 });
    });

    test('a follow-up that supplies the first due date flags it and rings', async () => {
      const first = await storeEmail({ body_text: BC_BODY().replace(/Bid Due: .*/, '') });
      const { bidId } = await service.ingestEmail(first);
      expect((await bidRow(bidId)).due_at).toBeNull();
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'bid' });
      raiseAdminAlert.mockClear();
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Reminder', received_at: new Date(NOW.getTime() - 30000) }));
      expect(await bidRow(bidId)).toMatchObject({ needs_date_confirmation: true, due_confirmed: false });
      expect(rung('addendum')).toHaveLength(1);
    });

    test('reminded bids do not fill the candidate list', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + 6 * DAY), due_confirmed: true, reminder_7d_sent_at: NOW });
      raiseAdminAlert.mockClear();
      expect(await service.sendDueReminders({ now: NOW })).toBe(0);
      expect((await bidRow(bidId)).updated_at).toBeTruthy();
    });

    test('saving a decision or a confirmed date closes the bell rows whose condition is met', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const insertAlert = (key) => mockPg('notifications').insert({ recipient_type: 'admin', category: 'lead', title: 't', body: 'b', metadata: JSON.stringify({ dedupeKey: key }) });
      await insertAlert(`bid-desk:new:${bidId}`);
      await insertAlert(`bid-desk:addendum:${bidId}:${randomUUID()}`);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ needs_date_confirmation: true });
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: await version(bidId) })).status).toBe(200);
      const open = async () => (await mockPg('notifications').whereRaw("metadata->>'dedupeKey' like ?", [`bid-desk:%${bidId}%`])
        .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'").select('metadata')).map((r) => r.metadata.dedupeKey);
      expect(await open()).toEqual([`bid-desk:new:${bidId}`]);
      expect((await call('PATCH', `/${bidId}`, { status: 'no_bid' })).status).toBe(200);
      expect(await open()).toEqual([]);
    });

    test('confirming a date leaves the bell for a closed SAM.gov notice open until the bid is decided', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ source: 'sam_gov', external_id: `c-${bidId}`, source_active: false, needs_date_confirmation: true });
      const closedKey = `bid-desk:addendum:${bidId}:sam:inactive`;
      // A deadline moved on a notice already closed is still a closure bell (addendumSpec), so it stays too.
      const movedKey = `bid-desk:addendum:${bidId}:sam:2026-11-05T19:00:00.000Z`;
      const emailKey = `bid-desk:addendum:${bidId}:${randomUUID()}`;
      for (const key of [closedKey, movedKey, emailKey]) {
        await mockPg('notifications').insert({ recipient_type: 'admin', category: 'lead', title: 't', body: 'b', metadata: JSON.stringify({ dedupeKey: key }) });
      }
      const open = async () => (await mockPg('notifications').whereRaw("metadata->>'dedupeKey' like ?", [`bid-desk:addendum:${bidId}:%`])
        .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'").select('metadata')).map((r) => r.metadata.dedupeKey);
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: await version(bidId) })).status).toBe(200);
      expect((await open()).sort()).toEqual([closedKey, movedKey].sort());
      expect((await call('PATCH', `/${bidId}`, { status: 'no_bid' })).status).toBe(200);
      expect(await open()).toEqual([]);
    });

    test('a changed date closes the reminders sent for the old one', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const key = `bid-desk:remind:${bidId}:7d:2026-10-21T03:59:00.000Z`;
      await mockPg('notifications').insert({ recipient_type: 'admin', category: 'lead', title: 't', body: 'b', metadata: JSON.stringify({ dedupeKey: key }) });
      expect((await call('PATCH', `/${bidId}`, { due_at: '2026-10-28T14:00', expected_updated_at: await version(bidId) })).status).toBe(200);
      const row = await mockPg('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]).first('metadata');
      expect(row.metadata.autoCleared).toBe(true);
    });

    test('the backfill attaching an old addendum to a live open bid rings nothing', async () => {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      raiseAdminAlert.mockClear();
      const out = await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', received_at: new Date(NOW.getTime() - 30000) }), { historical: true });
      expect(out).toMatchObject({ bidId, created: false, kind: 'addendum' });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });
  });

  describe('packages', () => {
    test('two packages of one project are two bids; a later email naming no package joins the only bid', async () => {
      const termite = await service.ingestEmail(await storeEmail({ body_text: BC_BODY().replace(': Pest Control', ': Termite Treatment') }));
      const access = await service.ingestEmail(await storeEmail({ body_text: BC_BODY().replace(': Pest Control', ': Access Control') }));
      expect(access.bidId).not.toBe(termite.bidId);
      // With two bids on the project, an email with no package is not guessed into either.
      const bare = BC_BODY().replace(': Pest Control', '');
      expect((await service.ingestEmail(await storeEmail({ body_text: bare }))).created).toBe(true);
    });

    test('with one bid on the project, an email naming no package joins it', async () => {
      const only = await service.ingestEmail(await storeEmail());
      const bare = BC_BODY().replace(': Pest Control', '');
      expect(await service.ingestEmail(await storeEmail({ body_text: bare }))).toMatchObject({ bidId: only.bidId, created: false });
    });
  });

  describe('automatic dates', () => {
    describe('a template date counts as confirmed when the bid is first filed', () => {
      test('a BuildingConnected invite with Bid Due is filed confirmed, and still rings its one bell', async () => {
        const out = await service.ingestEmail(await storeEmail());
        expect(await bidRow(out.bidId)).toMatchObject({ due_confirmed: true, needs_date_confirmation: false, due_source_line: 'Bid Due: October 20, 2026' });
        expect(rung('new')).toHaveLength(1);
      });

      test('history (the backfill) is never auto-confirmed', async () => {
        const out = await service.ingestEmail(await storeEmail(), { historical: true });
        expect(await bidRow(out.bidId)).toMatchObject({ historical: true, due_confirmed: false });
      });

      test('a template with no date, and a government email that is not a template, are filed with no date and unconfirmed', async () => {
        const noDate = await service.ingestEmail(await storeEmail({ body_text: 'x', subject: 'Invitation to bid', gmail_thread_id: `t-${randomUUID()}` }));
        expect(await bidRow(noDate.bidId)).toMatchObject({ due_at: null, due_confirmed: false });
        const gov = await service.ingestEmail(await storeEmail({
          from_address: 'purchasing@sample-county.example', from_name: 'Sample County Purchasing', subject: 'Request for Proposal 26-100 Pest Control Services',
          body_text: 'Proposals are due October 20, 2026 at 2:00 PM.', gmail_thread_id: `t-${randomUUID()}`,
        }));
        expect(gov.bidId).toBeTruthy();
        expect(await bidRow(gov.bidId)).toMatchObject({ due_at: null, due_confirmed: false });
      });

      test('a manual mark of a plain email stays unconfirmed', async () => {
        const email = await storeEmail({ from_address: 'manager@sample-hoa.example', subject: 'Quote request', body_text: 'Due October 20, 2026', gmail_thread_id: `t-${randomUUID()}` });
        const out = await service.markEmailAsBid(email.id);
        expect(await bidRow(out.bidId)).toMatchObject({ due_at: null, due_confirmed: false });
      });

      test('a bid whose first email is an addendum is not auto-confirmed', async () => {
        const out = await service.ingestEmail(await storeEmail({ subject: 'Addendum 1: Sample Ridge Residences', body_text: BC_BODY('Sample Ridge Residences', 'October 27, 2026') }));
        expect(out).toMatchObject({ created: true, kind: 'addendum' });
        expect(await bidRow(out.bidId)).toMatchObject({ due_confirmed: false });
      });

      test('a later email still flags a changed date and never overwrites the confirmed one (attachPatch is unchanged)', async () => {
        const first = await storeEmail();
        const { bidId } = await service.ingestEmail(first);
        const before = await bidRow(bidId);
        expect(before.due_confirmed).toBe(true);
        await service.ingestEmail(await storeEmail({
          gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1: Sample Ridge Residences',
          body_text: BC_BODY('Sample Ridge Residences', 'October 27, 2026'), received_at: new Date(NOW.getTime() - 30000),
        }));
        const after = await bidRow(bidId);
        expect(after.due_at.toISOString()).toBe(before.due_at.toISOString());
        expect(after).toMatchObject({ due_confirmed: true, needs_date_confirmation: true });
      });

      test('a confirmed template date reminds without the operator touching it', async () => {
        const { bidId } = await service.ingestEmail(await storeEmail({ body_text: BC_BODY('Sample Ridge Residences', 'October 5, 2026') }));
        raiseAdminAlertWithReopen.mockClear();
        expect(await service.sendDueReminders({ now: NOW })).toBe(1);
        expect((await bidRow(bidId)).reminder_7d_sent_at).not.toBeNull();
      });
    });

    describe('a bid whose due date passed closes itself', () => {
      const DUE_PAST = (days) => new Date(NOW.getTime() - days * DAY);
      async function openBid(over = {}) {
        const { bidId } = await service.ingestEmail(await storeEmail({ body_text: 'x', gmail_thread_id: `t-${randomUUID()}`, subject: `RFP ${randomUUID()}` }));
        await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: DUE_PAST(2), ...over });
        return bidId;
      }
      const ring = (bidId, key = `bid-desk:new:${bidId}`) => mockPg('notifications').insert({ recipient_type: 'admin', category: 'lead', title: 't', body: 'b', metadata: JSON.stringify({ dedupeKey: key }) });
      const openBells = async (bidId) => (await mockPg('notifications').whereRaw("metadata->>'dedupeKey' like ?", [`bid-desk:%${bidId}%`])
        .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'").select('metadata')).map((r) => r.metadata.dedupeKey).sort();

      test('a new bid 2 days past due closes as no bid with the note, and its bells close like an operator decision', async () => {
        const bidId = await openBid();
        await ring(bidId);
        await ring(bidId, `bid-desk:remind:${bidId}:2d:x`);
        await ring(bidId, `bid-desk:addendum:${bidId}:${randomUUID()}`);
        const other = await openBid({ due_at: DUE_PAST(0.2) });
        await ring(other);
        const before = await bidRow(bidId);
        raiseAdminAlert.mockClear();
        expect(await service.closeLapsedBids({ now: NOW })).toBe(1);
        const after = await bidRow(bidId);
        expect(after).toMatchObject({ status: 'no_bid', decision_note: 'Closed by itself: the due date (Sep 29) passed with no decision.' });
        expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
        expect(await openBells(bidId)).toEqual([]);
        expect(await openBells(other)).toEqual([`bid-desk:new:${other}`]);
        expect((await bidRow(other)).status).toBe('new');
        // Nothing is rung or sent by closing.
        expect(raiseAdminAlert).not.toHaveBeenCalled();
        expect(await service.closeLapsedBids({ now: NOW })).toBe(0);
      });

      test('the 15-minute tick closes it and reports the count', async () => {
        const bidId = await openBid();
        const result = await service.runBidDeskTick({ now: NOW });
        expect(result.autoClosed).toBe(1);
        expect((await bidRow(bidId)).status).toBe('no_bid');
      });

      test('a bid marked bid, a submitted bid, a bid with no date and a decided bid are left alone', async () => {
        const marked = await openBid({ status: 'bid' });
        const submitted = await openBid({ submitted_at: DUE_PAST(3) });
        const undated = await openBid({ due_at: null });
        const declined = await openBid({ status: 'no_bid', decision_note: 'too far' });
        expect(await service.closeLapsedBids({ now: NOW })).toBe(0);
        expect((await bidRow(marked)).status).toBe('bid');
        expect((await bidRow(submitted)).status).toBe('new');
        expect((await bidRow(undated)).status).toBe('new');
        expect(await bidRow(declined)).toMatchObject({ status: 'no_bid', decision_note: 'too far' });
      });

      test('a date flagged for an addendum check waits 30 days', async () => {
        const waiting = await openBid({ needs_date_confirmation: true, due_at: DUE_PAST(5) });
        const stale = await openBid({ needs_date_confirmation: true, due_at: DUE_PAST(31) });
        expect(await service.closeLapsedBids({ now: NOW })).toBe(1);
        expect((await bidRow(waiting)).status).toBe('new');
        expect((await bidRow(stale)).status).toBe('no_bid');
      });

      test('a bid the owner sets back to new keeps the note and never closes itself again', async () => {
        const bidId = await openBid();
        await service.closeLapsedBids({ now: NOW });
        expect((await call('PATCH', `/${bidId}`, { status: 'new' })).status).toBe(200);
        const reopened = await bidRow(bidId);
        expect(reopened.status).toBe('new');
        expect(reopened.decision_note).toMatch(/^Closed by itself/);
        expect(await service.closeLapsedBids({ now: new Date(NOW.getTime() + 60 * DAY) })).toBe(0);
        expect((await bidRow(bidId)).status).toBe('new');
      });
    });
  });

  describe('manual mark', () => {
    test('files a bid from one email with source manual and no bell, and answers the same bid the second time', async () => {
      const email = await storeEmail({ from_address: 'manager@sample-hoa.example', subject: 'Grounds pest control quote', body_text: 'Please send pricing.' });
      const out = await service.markEmailAsBid(email.id);
      expect(out).toMatchObject({ created: true });
      expect(await bidRow(out.bidId)).toMatchObject({ source: 'manual', due_at: null, project_title: null, notified_at: null });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect(await service.markEmailAsBid(email.id)).toEqual({ bidId: out.bidId, created: false, alreadyFiled: true });
      expect(await service.markEmailAsBid(randomUUID())).toEqual({ error: 'email_not_found' });
    });
  });

  describe('a notice whose title does not name our work', () => {
    const notice = (title) => storeEmail({
      from_address: 'procurement-notifications@opengov.com', from_name: 'OpenGov Procurement', subject: `Sample County has invited you to: ${title}`,
      body_text: `Sample County has invited you to the following opportunity:\n${title}\nView Opportunity`,
      authentication_results: 'mx.google.com; dkim=pass header.i=@opengov.com; spf=pass smtp.mailfrom=opengov.com; dmarc=pass header.from=opengov.com',
    });
    test('is listed as Check with no alert, and closes itself after 14 days', async () => {
      const { bidId, created } = await service.ingestEmail(await notice('Facility Maintenance Services'));
      expect(created).toBe(true);
      expect(await mockPg('bid_opportunities').where({ id: bidId }).first()).toMatchObject({ trade_unclear: true, status: 'new', source: 'gov_email', project_title: 'Facility Maintenance Services' });
      expect((await mockPg('bid_opportunity_emails').where({ bid_id: bidId }).first()).alert_kind).toBeNull();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      await mockPg('bid_opportunities').where({ id: bidId }).update({ created_at: new Date(NOW.getTime() - 15 * DAY) });
      await service.closeLapsedBids({ now: NOW });
      expect(await mockPg('bid_opportunities').where({ id: bidId }).first()).toMatchObject({ status: 'no_bid', decision_note: 'Closed by itself: 14 days passed with no decision.' });
    });
    test('an addendum and the date reminders stay silent until it is marked Bid', async () => {
      const first = await notice('Facility Maintenance Services');
      const { bidId } = await service.ingestEmail(first);
      const addendum = () => storeEmail({ from_address: 'procurement@fixture-county.example', subject: 'Addendum 1: Facility Maintenance Services', body_text: 'Addendum 1. Bid Due: October 3, 2026', gmail_thread_id: first.gmail_thread_id });
      const rung = () => raiseAdminAlert.mock.calls.length + raiseAdminAlertWithReopen.mock.calls.length;
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: new Date(NOW.getTime() + 2 * DAY), due_confirmed: true, questions_due_at: new Date(NOW.getTime() + DAY) });
      await service.sendDueReminders({ now: NOW });
      expect(rung()).toBe(0);
      await service.sendDateReminders({ now: NOW });
      expect(rung()).toBe(0);
      expect((await service.ingestEmail(await addendum())).bidId).toBe(bidId);
      expect(rung()).toBe(0);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'bid', needs_date_confirmation: false });
      await service.ingestEmail(await addendum());
      expect(rung()).toBe(1);
    });
    test('a date change from the same site rings once the bid is marked Bid, though its title still names no trade', async () => {
      const first = await notice('Facility Maintenance Services');
      const { bidId } = await service.ingestEmail(first);
      const change = async () => {
        const email = await notice('Facility Maintenance Services');
        await mockPg('emails').where({ id: email.id }).update({ subject: 'Date change: Facility Maintenance Services', gmail_thread_id: first.gmail_thread_id });
        return service.ingestEmail(await mockPg('emails').where({ id: email.id }).first());
      };
      const rung = () => raiseAdminAlert.mock.calls.length + raiseAdminAlertWithReopen.mock.calls.length;
      expect(await change()).toMatchObject({ bidId, created: false, kind: 'addendum' });
      expect(rung()).toBe(0);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'bid', needs_date_confirmation: false });
      expect((await change()).bidId).toBe(bidId);
      expect(rung()).toBe(1);
    });
    test('is left out when it plainly names another trade, and in old mail', async () => {
      expect(await service.ingestEmail(await notice('Roofing Replacement'))).toEqual({ skipped: 'outside_trade' });
      expect(await service.ingestEmail(await notice('Facility Maintenance Services'), { historical: true })).toEqual({ skipped: 'outside_trade' });
    });
    test('a title that names our work rings as before', async () => {
      const { bidId } = await service.ingestEmail(await notice('Pest Control Services'));
      expect((await mockPg('bid_opportunities').where({ id: bidId }).first()).trade_unclear).toBe(false);
      expect(raiseAdminAlert).toHaveBeenCalled();
    });
  });

  describe('the bid sites', () => {
    const sites = async () => Object.fromEntries((await (await fetch(`${baseUrl}/api/admin/bid-desk/sites`)).json()).sites.map((site) => [site.key, site]));
    test('mail from a site means we are signed up; a county office counts only its purchasing mail', async () => {
      await mockPg('emails').whereRaw("from_address ~* '(opengov|demandstar|charlottecountyfl|punta|beaconbid)'").update({ from_address: 'other@fixture.example' });
      const ago = (days) => new Date(Date.now() - days * DAY);
      await storeEmail({ from_address: 'OpenGov <notify@opengov.com>', subject: 'Welcome', received_at: ago(3) });
      await storeEmail({ from_address: 'support@demandstar.com', subject: 'Welcome', received_at: ago(120) });
      await storeEmail({ from_address: 'permits@charlottecountyfl.gov', subject: 'Your permit', received_at: ago(3) });
      await storeEmail({ from_address: 'someone@notopengov.example', subject: 'Beacon Bid', received_at: ago(1) });
      const before = await sites();
      expect(before.opengov).toMatchObject({ signedUp: true, quiet: false, name: 'OpenGov', logo: '/brands/opengov.png' });
      expect(before.openbids).toMatchObject({ signedUp: true, quiet: true });
      expect([before.charlotte.signedUp, before.beacon.signedUp, before.punta_gorda.signedUp]).toEqual([false, false, false]);
      await storeEmail({ from_address: 'permits@charlottecountyfl.gov', subject: 'Vendor registration received', received_at: ago(2) });
      expect((await sites()).charlotte.signedUp).toBe(true);
    });
    test('Bonfire and Punta Gorda count when they write from the bid systems they use', async () => {
      await mockPg('emails').whereRaw("from_address ~* '(bonfirehub|eunasolutions|ionwave|punta)'").update({ from_address: 'other@fixture.example' });
      await storeEmail({ from_address: 'support.openbids@eunasolutions.com', subject: 'Your bids', received_at: new Date() });
      const before = await sites();
      expect([before.bonfire.signedUp, before.punta_gorda.signedUp]).toEqual([false, false]);
      await storeEmail({ from_address: 'support.procurement@eunasolutions.com', subject: 'Welcome', received_at: new Date() });
      await storeEmail({ from_address: 'notify@customer.ionwave.net', subject: 'Welcome', received_at: new Date() });
      const after = await sites();
      expect([after.bonfire.signedUp, after.punta_gorda.signedUp]).toEqual([true, true]);
    });
    test('tries the patterns once on each sender, however many emails they sent', async () => {
      const { listSites } = require('../services/bid-desk/sites');
      let read;
      const keep = (query) => { if (/emails/.test(query.sql)) read = query; };
      mockPg.on('query', keep);
      try { await listSites(); } finally { mockPg.removeListener('query', keep); }
      expect(read.sql).toMatch(/from "senders" where from_address ~\* /);
      expect(read.sql).not.toMatch(/from "emails" where from_address ~\* /);
    });
    test('every site has its logo file', () => {
      const { SITES } = require('../services/bid-desk/sites');
      for (const { logo } of SITES) expect(require('fs').existsSync(require('path').join(__dirname, '../../client/public/brands', logo))).toBe(true);
    });
  });

  describe('not our work', () => {
    const NOTE = 'Not our work: mowing, edging or trimming (owner 2026-10-29).';
    const CC_AUTH = 'mx.google.com; dkim=permerror (no key for signature) header.i=@charlottecountyfl.gov header.s=s1; spf=pass (google.com: domain of bounces+1-2@em1.charlottecountyfl.gov designates 192.0.2.1 as permitted sender) smtp.mailfrom="bounces+1-2@em1.charlottecountyfl.gov"; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=charlottecountyfl.gov';
    const ccNotice = (number, project, threadId = `t-cc-${randomUUID()}`) => storeEmail({
      from_address: 'bcc-purchasing@charlottecountyfl.gov', from_name: 'Charlotte County Purchasing', gmail_thread_id: threadId,
      authentication_results: CC_AUTH, subject: `Charlotte County Purchasing Addendum Notification for Bid ${number}`,
      body_text: [
        'Charlotte County Purchasing Division', '100 Sample Circle, Suite 1 Sampleport, FL 33948 941-555-0100',
        `Addendum Notification for Bid ${number}`,
        `An addendum has been added to Charlotte County Purchasing Request for Bid: 20260601 - ${project}`,
      ].join('\n'),
    });
    test('a new county bid is filed from its subject, and its addendum joins it and names the project', async () => {
      const request = await storeEmail({
        from_address: 'bcc-purchasing@charlottecountyfl.gov', authentication_results: CC_AUTH,
        subject: 'Charlotte County Purchasing Request for Bid 26-601', body_text: 'Unread wording',
      });
      const first = await service.ingestEmail(request);
      expect(await bidRow(first.bidId)).toMatchObject({ status: 'new', solicitation_number: '26-601', project_title: null });
      expect(rung('new')).toHaveLength(1);
      const second = await service.ingestEmail(await ccNotice('26-601', 'Sample Park Pest Control'));
      expect(second).toMatchObject({ created: false, bidId: first.bidId, kind: 'addendum' });
      expect(await bidRow(first.bidId)).toMatchObject({ project_title: 'Sample Park Pest Control' });
    });
    // A BuildingConnected invite that names no package, so the title is the project alone.
    const bcInvite = (project) => storeEmail({
      subject: `Fixture Build Co has invited you to bid on ${project}`,
      body_text: BC_BODY(project).replace(': Pest Control', ''),
    });
    test('a county notice for mowing is filed as no bid with the note, rings no bell and owes none', async () => {
      const out = await service.ingestEmail(await ccNotice('26-694', 'Lot Mowing for Code Compliance - Annual Contract'));
      expect(out).toMatchObject({ created: true });
      expect(await bidRow(out.bidId)).toMatchObject({
        status: 'no_bid', decision_note: NOTE, project_title: expect.stringContaining('Lot Mowing'), historical: false,
      });
      const [link] = await links(out.bidId);
      expect(link.alert_kind).toBeNull();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect(raiseAdminAlertWithReopen).not.toHaveBeenCalled();
      await service.deliverOwedAlerts();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('a BuildingConnected invite for grounds maintenance is filed as no bid', async () => {
      const out = await service.ingestEmail(await bcInvite('Grounds Maintenance'));
      expect(out).toMatchObject({ created: true });
      expect(await bidRow(out.bidId)).toMatchObject({ source: 'buildingconnected', status: 'no_bid', decision_note: NOTE });
      expect(rung('new')).toHaveLength(0);
    });

    test('mowing with fertilization, and a plain pest control invite, are filed as new with a bell', async () => {
      const mixed = await service.ingestEmail(await bcInvite('Mowing and Fertilization'));
      expect(await bidRow(mixed.bidId)).toMatchObject({ status: 'new', decision_note: null });
      const pest = await service.ingestEmail(await storeEmail());
      expect(await bidRow(pest.bidId)).toMatchObject({ status: 'new', decision_note: null });
      expect(rung('new')).toHaveLength(2);
    });

    test('a package that names our work keeps the bid', async () => {
      const out = await service.ingestEmail(await storeEmail({
        subject: 'Fixture Build Co has invited you to bid on Lot Mowing', body_text: BC_BODY('Lot Mowing'),
      }));
      expect(await bidRow(out.bidId)).toMatchObject({ package_name: 'Pest Control', status: 'new' });
    });

    test('a person marking a mowing email as a bid is never declined', async () => {
      const email = await storeEmail({ from_address: 'manager@sample-hoa.example', subject: 'Lot Mowing quote', body_text: 'Please send pricing for lot mowing.' });
      const out = await service.markEmailAsBid(email.id);
      expect(out).toMatchObject({ created: true });
      expect(await bidRow(out.bidId)).toMatchObject({ source: 'manual', status: 'new', decision_note: null });
    });

    test('a later addendum joins the declined bid and rings nothing; the bid stays no bid', async () => {
      const first = await service.ingestEmail(await ccNotice('26-694', 'Lot Mowing for Code Compliance - Annual Contract', 't-cc-a'));
      const second = await service.ingestEmail(await ccNotice('26-694', 'Lot Mowing for Code Compliance - Annual Contract', 't-cc-b'));
      expect(second).toMatchObject({ created: false, bidId: first.bidId, kind: 'addendum' });
      expect(await links(first.bidId)).toHaveLength(2);
      expect((await links(first.bidId)).map((l) => l.alert_kind)).toEqual([null, null]);
      expect(await bidRow(first.bidId)).toMatchObject({ status: 'no_bid', decision_note: NOTE });
      await service.deliverOwedAlerts();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect(raiseAdminAlertWithReopen).not.toHaveBeenCalled();
    });

    test('an open mowing bid filed before the rule is left alone by a later notice', async () => {
      const open = await service.ingestEmail(await ccNotice('26-674', 'Facilities Grounds Maintenance - Annual Contract'));
      // Put the row back as it stood before the rule: open, no note.
      await mockPg('bid_opportunities').where({ id: open.bidId }).update({ status: 'new', decision_note: null });
      await service.ingestEmail(await ccNotice('26-674', 'Facilities Grounds Maintenance - Annual Contract'));
      expect(await bidRow(open.bidId)).toMatchObject({ status: 'new', decision_note: null });
    });
  });

  describe('admin routes', () => {
    async function filed() {
      const first = await storeEmail();
      const { bidId } = await service.ingestEmail(first);
      await service.ingestEmail(await storeEmail({ gmail_thread_id: first.gmail_thread_id, subject: 'Addendum 1', body_text: 'x', received_at: new Date(NOW.getTime() - 30000) }));
      return { bidId, first };
    }

    test('list shows the date, its source line, days left and the email count; detail lists the attached emails', async () => {
      const { bidId, first } = await filed();
      const list = await call('GET', '/');
      const row = list.body.bids.find((b) => b.id === bidId);
      expect(row).toMatchObject({ due_confirmed: true, needs_date_confirmation: true, due_source_line: 'Bid Due: October 20, 2026', email_count: 2, first_subject: first.subject, trades: expect.any(Array) });
      expect(typeof row.days_left).toBe('number');
      const detail = await call('GET', `/${bidId}`);
      expect(detail.body.emails.map((e) => e.kind)).toEqual(['invite', 'addendum']);
      expect(detail.body.emails[0]).toMatchObject({ email_id: first.id, subject: first.subject });
      expect((await call('GET', `/${randomUUID()}`)).status).toBe(404);
    });

    test('a typed date is ET, confirmed, clears the flag and restarts the reminders; clearing it un-confirms', async () => {
      const { bidId } = await filed();
      await mockPg('bid_opportunities').where({ id: bidId }).update({ reminder_7d_sent_at: NOW, reminder_2d_sent_at: NOW });
      // A date save without the version the page showed is refused.
      expect((await call('PATCH', `/${bidId}`, { due_at: '2026-10-28T14:00' })).status).toBe(409);
      const typed = await call('PATCH', `/${bidId}`, { due_at: '2026-10-28T14:00', expected_updated_at: await version(bidId) });
      expect(typed.status).toBe(200);
      const row = await bidRow(bidId);
      expect(row.due_at.toISOString()).toBe('2026-10-28T18:00:00.000Z');
      // The typed date is not the email's date: the email line no longer describes it.
      expect(row).toMatchObject({ due_confirmed: true, needs_date_confirmation: false, reminder_7d_sent_at: null, reminder_2d_sent_at: null, due_source_line: null });
      await call('PATCH', `/${bidId}`, { due_at: null, expected_updated_at: await version(bidId) });
      expect(await bidRow(bidId)).toMatchObject({ due_at: null, due_confirmed: false, due_source_line: null });
      // Only one real Eastern clock reading is accepted.
      for (const bad of ['2026-02-30T10:00', '2026-10-05T24:00', '2026-10-05T99:99', '2026-03-08T02:30', '2026-11-01T01:30']) {
        expect((await call('PATCH', `/${bidId}`, { due_at: bad, expected_updated_at: await version(bidId) })).status).toBe(400);
      }
      expect((await call('PATCH', `/${bidId}`, { due_at: '2026-11-01T03:30', expected_updated_at: await version(bidId) })).status).toBe(200);
    });

    test('confirm_due confirms the date as read; with no date it is refused', async () => {
      const { bidId } = await filed();
      // A date the operator has not confirmed yet (a template date arrives confirmed, so put it back).
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: false });
      // The page sends the version it showed; a bid changed since then (an addendum filed) is refused.
      const seen = await version(bidId);
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true })).status).toBe(409);
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: '2026-01-01T00:00:00.000Z' })).status).toBe(409);
      expect(await bidRow(bidId)).toMatchObject({ due_confirmed: false });
      // A second addendum on an already-flagged bid changes no field but still moves the version.
      await mockPg('bid_opportunities').where({ id: bidId }).update({ needs_date_confirmation: true });
      const flagged = (await call('GET', `/${bidId}`)).body.bid.updated_at;
      await service.ingestEmail(await storeEmail({ gmail_thread_id: (await bidRow(bidId)).gmail_thread_id, subject: 'Addendum 2', body_text: 'See the portal.', received_at: new Date(NOW.getTime() - 20000) }));
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: flagged })).status).toBe(409);
      const current = (await call('GET', `/${bidId}`)).body.bid.updated_at;
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: current })).status).toBe(200);
      expect(seen).toBeTruthy();
      expect(await bidRow(bidId)).toMatchObject({ due_confirmed: true, needs_date_confirmation: false });
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_at: null, due_confirmed: false });
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: await version(bidId) })).status).toBe(400);
    });

    test('status and note save together; every status is accepted', async () => {
      const { bidId } = await filed();
      for (const status of ['bid', 'no_bid', 'submitted', 'won', 'lost', 'new']) {
        expect((await call('PATCH', `/${bidId}`, { status, decision_note: `note ${status}` })).status).toBe(200);
        expect(await bidRow(bidId)).toMatchObject({ status, decision_note: `note ${status}` });
      }
      await call('PATCH', `/${bidId}`, { decision_note: '' });
      expect((await bidRow(bidId)).decision_note).toBeNull();
    });

    test('mark an email as a bid by id', async () => {
      const email = await storeEmail({ from_address: 'manager@sample-hoa.example', subject: 'Quote request', body_text: 'x' });
      const made = await call('POST', '/from-email', { email_id: email.id });
      expect(made).toMatchObject({ status: 201, body: { ok: true, created: true } });
      expect((await call('POST', '/from-email', { email_id: email.id })).status).toBe(200);
      expect((await call('POST', '/from-email', { email_id: randomUUID() })).status).toBe(404);
    });
  });

  // The bell's No bid / Bid buttons (services/bid-desk/alert-buttons.js): served for the bid as
  // it stands, and a tap runs the same save step as the page, under its lock.
  describe('bell buttons', () => {
    let buttons;
    let NotificationService;
    const TECH = randomUUID();
    beforeAll(() => {
      buttons = require('../services/admin-alert-buttons');
      NotificationService = require('../services/notification-service');
    });

    // The new-bid row as raise() stores it (the emitter itself: bid-alert-buttons.test.js).
    async function bellFor(bidId) {
      const { bidButtons } = require('../services/bid-desk/alert-buttons');
      const [row] = await mockPg('notifications').insert({
        recipient_type: 'admin', category: 'lead', title: 'Estimates — review the bid invite from Fixture Build Co', body: 'Sample Ridge Residences.',
        link: `/admin/bid-desk?bid=${bidId}`, metadata: JSON.stringify({ dedupeKey: `bid-desk:new:${bidId}`, bidId, buttons: bidButtons() }),
      }).returning('id');
      return row.id;
    }
    const served = async (id) => {
      const rows = await mockPg('notifications').where({ id }).select('id', 'done_at', 'metadata');
      const [row] = await buttons.withAlertButtons(rows, { role: 'admin' });
      return (row.actions || []).map((action) => action.id);
    };
    const versionOf = async (id) => (await mockPg('notifications').where({ id })
      .first(mockPg.raw(`${NotificationService._private.NOTIFICATION_VERSION_SQL} AS version`))).version;
    const tap = async (id, actionId) => buttons.runAlertButton({ notificationId: id, actionId, version: await versionOf(id), technicianId: TECH, role: 'admin' });
    const bell = (id) => mockPg('notifications').where({ id }).first('done_at', 'metadata');

    test('an unconfirmed date serves No bid only; a confirmed one serves Bid too; a decided bid serves none', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: false });
      const id = await bellFor(bidId);
      expect(await served(id)).toEqual(['no_bid']);
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: await version(bidId) })).status).toBe(200);
      expect(await served(id)).toEqual(['no_bid', 'bid']);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'no_bid' });
      expect(await served(id)).toEqual([]);
    });

    test('No bid saves the decision through the page\'s step: the bid and its bells close, and the tap is recorded', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const id = await bellFor(bidId);
      await expect(tap(id, 'no_bid')).resolves.toEqual({ status: 200, body: { success: true, message: 'Marked No bid.' } });
      expect((await bidRow(bidId)).status).toBe('no_bid');
      const after = await bell(id);
      expect(after.done_at).not.toBeNull();
      expect(after.metadata.buttonTaps).toEqual([expect.objectContaining({ action: 'no_bid', by: TECH, outcome: 'done' })]);
      expect(after.metadata).not.toHaveProperty('buttonClaim');
      // A second tap does nothing.
      await expect(tap(id, 'no_bid')).resolves.toMatchObject({ status: 409 });
      expect((await bell(id)).metadata.buttonTaps).toHaveLength(1);
    });

    test('Bid before the date is confirmed saves nothing and leaves the row open; after it, Bid saves', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      await mockPg('bid_opportunities').where({ id: bidId }).update({ due_confirmed: false });
      const id = await bellFor(bidId);
      await expect(tap(id, 'bid')).resolves.toEqual({ status: 409, body: { error: 'date_not_confirmed', message: 'Confirm the due date on the Bid desk first.' } });
      expect((await bidRow(bidId)).status).toBe('new');
      expect((await bell(id)).done_at).toBeNull();
      expect((await call('PATCH', `/${bidId}`, { confirm_due: true, expected_updated_at: await version(bidId) })).status).toBe(200);
      await expect(tap(id, 'bid')).resolves.toEqual({ status: 200, body: { success: true, message: 'Marked Bid.' } });
      expect((await bidRow(bidId)).status).toBe('bid');
      expect((await bell(id)).metadata.buttonTaps.map((t) => t.outcome)).toEqual(['date_not_confirmed', 'done']);
    });

    test('a bid decided on the page meanwhile: the tap saves nothing and closes the row with that note', async () => {
      const { bidId } = await service.ingestEmail(await storeEmail());
      const id = await bellFor(bidId);
      await mockPg('bid_opportunities').where({ id: bidId }).update({ status: 'bid' });
      await expect(tap(id, 'no_bid')).resolves.toMatchObject({ status: 409, body: { error: 'decided' } });
      expect((await bidRow(bidId)).status).toBe('bid');
      expect((await bell(id)).done_at).not.toBeNull();
    });
  });
});
