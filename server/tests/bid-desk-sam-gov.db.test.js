// Bid Desk SAM.gov reader through PostgreSQL: the migration (down, up), filing a notice once, the
// cursor, the one notification per new bid and its retry. A fake fetch stands in for SAM.gov. Every write runs in a
// transaction that is rolled back. Synthetic notices only. Skips without DATABASE_URL (CI runs it).
const SKIP = !process.env.DATABASE_URL;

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

const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261022190000_bid_desk_sam_gov');
const owedMigration = require('../models/migrations/20261023010000_bid_desk_bid_owed_alerts');
const sourceDueMigration = require('../models/migrations/20261023020000_bid_desk_source_due_at');
const sourceActiveMigration = require('../models/migrations/20261023030000_bid_desk_source_active');
const service = require('../services/bid-desk');
const sam = require('../services/bid-desk/sam-gov');
const samKey = require('../services/bid-desk/sam-key-expiry');
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
const { raiseAdminAlertWithReopen } = require('../services/admin-alert-episodes');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;

const NOW = new Date('2026-10-22T12:00:00Z');

function notice(id, overrides = {}) {
  return {
    noticeId: id,
    title: `Pest Control Services ${id}`,
    solicitationNumber: `SOL-${id}`,
    fullParentPathName: 'SAMPLE DEPARTMENT.SAMPLE OFFICE',
    type: 'Solicitation',
    active: 'Yes',
    responseDeadLine: '2026-11-05T14:00:00-05:00',
    placeOfPerformance: { city: { name: 'Sampleville' }, state: { code: 'FL' }, zip: '34200' },
    uiLink: `https://sam.gov/opp/${id}/view`,
    ...overrides,
  };
}

// A fake SAM.gov: the same notices for every NAICS code (the reader de-duplicates them by notice id).
function fakeFetch(notices) {
  return jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ totalRecords: notices.length, opportunitiesData: notices }) }));
}

describeDb('Bid Desk SAM.gov reader (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    mockPg = database;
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
    if (database) await database.destroy();
  });

  const samBids = () => mockPg('bid_opportunities').where({ source: 'sam_gov' }).orderBy('created_at');
  const cursorState = async () => JSON.parse((await mockPg('system_settings').where({ key: sam.CURSOR_KEY }).first('value')).value);
  const cursor = async () => (await cursorState()).from;

  test('the migrations are reversible and the old sources still pass the check', async () => {
    await sourceActiveMigration.down(mockPg);
    await sourceDueMigration.down(mockPg);
    await owedMigration.down(mockPg);
    expect(await mockPg.schema.hasColumn('bid_opportunities', 'owed_alert_kind')).toBe(false);
    await migration.down(mockPg);
    expect(await mockPg.schema.hasColumn('bid_opportunities', 'external_id')).toBe(false);
    await expect(mockPg.transaction((t) => t('bid_opportunities').insert({ source: 'sam_gov' }))).rejects.toThrow(/source_check/);
    await migration.up(mockPg);
    await owedMigration.up(mockPg);
    await sourceDueMigration.up(mockPg);
    await sourceActiveMigration.up(mockPg);
    expect(await mockPg.schema.hasColumn('bid_opportunities', 'external_url')).toBe(true);
    expect(await mockPg.schema.hasColumn('bid_opportunities', 'owed_alert_kind')).toBe(true);
    await mockPg('bid_opportunities').insert({ source: 'gov_email' });
  });

  test('the files a notice lists are kept by name, a new one is added, and a notice that lists none changes nothing', async () => {
    const link = (hex) => `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${hex}/download`;
    const [one, two] = ['a'.repeat(32), 'b'.repeat(32)];
    const run = (over) => {
      const search = fakeFetch([notice('n-f', over)]);
      const fetchImpl = jest.fn((url, options) => (String(url).includes('/resources/files/')
        ? Promise.resolve({ headers: new Headers({ location: `https://files.example/x?response-content-disposition=attachment%3B%20filename%3D${String(url).includes(one) ? 'PWS.docx' : 'QA.pdf'}` }) })
        : search(url, options)));
      return sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' }).then(() => fetchImpl.mock.calls.filter(([url]) => String(url).includes('/resources/files/')).length);
    };
    const names = async () => (await mockPg('bid_opportunities').where({ external_id: 'n-f' }).first()).source_files.map((file) => file.name);
    expect(await run({ resourceLinks: [link(one)] })).toBe(1);
    expect(await names()).toEqual(['PWS.docx']);
    expect(await run({ resourceLinks: [link(one), link(two)] })).toBe(1);
    expect(await names()).toEqual(['PWS.docx', 'QA.pdf']);
    expect(await run({ resourceLinks: null })).toBe(0);
    expect(await names()).toEqual(['PWS.docx', 'QA.pdf']);
  });

  test('a notice is filed once, rings once, and the cursor moves to yesterday', async () => {
    const fetchImpl = fakeFetch([notice('n-1'), notice('n-2', { placeOfPerformance: { state: { code: 'FL' }, zip: '32202' } })]);
    const first = await sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' });
    expect(first).toMatchObject({ read: 2, filed: 1, rung: 1, skippedByReason: { outside_area: 1 } });
    expect(fetchImpl).toHaveBeenCalledTimes(sam.NAICS_CODES.length);
    const [bid] = await samBids();
    expect(bid).toMatchObject({ external_id: 'n-1', external_url: 'https://sam.gov/opp/n-1/view', due_confirmed: true, status: 'new' });
    expect(bid.notified_at).not.toBeNull();
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe(`bid-desk:new:${bid.id}`);
    expect(await cursor()).toBe('2026-10-21');

    const second = await sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' });
    expect(second).toMatchObject({ filed: 0, rung: 0, skippedByReason: { already_filed: 1 } });
    expect(await samBids()).toHaveLength(1);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('a grounds-upkeep notice is filed as no bid with no bell; a mixed one is filed as new and rings', async () => {
    const upkeep = (id) => notice(id, { title: 'Grounds Maintenance Services' });
    const mixed = notice('n-fert', { title: 'Mowing and Fertilization' });
    const run = await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([upkeep('n-1'), mixed]), apiKey: 'test-key' });
    expect(run).toMatchObject({ filed: 2, rung: 1 });
    const declined = await mockPg('bid_opportunities').where({ external_id: 'n-1' }).first();
    expect(declined).toMatchObject({
      status: 'no_bid', decision_note: 'Not our work: mowing, edging or trimming (owner 2026-10-29).', owed_alert_kind: null, owed_alert_key: null, notified_at: null,
    });
    expect(await mockPg('bid_opportunities').where({ external_id: 'n-fert' }).first()).toMatchObject({ status: 'new', decision_note: null });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][2].dedupeKey).not.toContain(declined.id);
    // A republished notice (new deadline) refreshes the declined bid but rings nothing.
    raiseAdminAlert.mockClear();
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([{ ...upkeep('n-1'), responseDeadLine: '2026-11-12T14:00:00-05:00' }]), apiKey: 'test-key' });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect((await mockPg('bid_opportunities').where({ external_id: 'n-1' }).first()).status).toBe('no_bid');
  });

  test('a failed bell stays owed and the 15-minute sweep rings it; a decided bid never rings', async () => {
    raiseAdminAlert.mockRejectedValueOnce(new Error('bell down'));
    const first = await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-3'), notice('n-4')]), apiKey: 'test-key' });
    expect(first.filed).toBe(2);
    expect(first.rung).toBe(1);
    const owed = (await samBids()).find((b) => b.owed_alert_kind === 'new');
    expect(owed).toBeTruthy();
    expect(owed.notified_at).toBeNull();

    // The email intake's own sweep delivers it, not only the next daily SAM.gov run.
    expect(await service.deliverOwedAlerts()).toBe(1);
    const rung = await mockPg('bid_opportunities').where({ id: owed.id }).first();
    expect(rung.notified_at).not.toBeNull();
    expect(rung.owed_alert_kind).toBeNull();

    const other = (await samBids()).find((b) => b.id !== owed.id);
    await mockPg('bid_opportunities').where({ id: other.id }).update({ status: 'no_bid', owed_alert_kind: 'new', owed_alert_key: `bid-desk:new:${other.id}` });
    raiseAdminAlert.mockClear();
    expect(await service.deliverOwedAlerts()).toBe(0);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect((await mockPg('bid_opportunities').where({ id: other.id }).first()).owed_alert_kind).toBeNull();
  });

  test('a republished notice refreshes the bid: a new deadline replaces an unconfirmed date and rings an addendum', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-6')]), apiKey: 'test-key' });
    // A filed deadline arrives confirmed; put it back to unconfirmed, the state this test is about.
    await mockPg('bid_opportunities').where({ external_id: 'n-6' }).update({ due_confirmed: false, reminder_7d_sent_at: NOW, reminder_2d_sent_at: NOW });
    raiseAdminAlert.mockClear();
    const moved = notice('n-6', { title: 'Pest Control Services n-6 (amended)', responseDeadLine: '2026-11-12T14:00:00-05:00' });
    const result = await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([moved]), apiKey: 'test-key' });
    expect(result).toMatchObject({ filed: 0, refreshed: 1, rung: 1 });
    const [bid] = await samBids();
    expect(bid.project_title).toBe('Pest Control Services n-6 (amended)');
    expect(new Date(bid.due_at).toISOString()).toBe('2026-11-12T19:00:00.000Z');
    expect(bid.due_confirmed).toBe(false);
    expect(bid.needs_date_confirmation).toBe(true);
    // Reminders start over for the new date.
    expect(await mockPg('bid_opportunities').where({ id: bid.id }).first('reminder_7d_sent_at', 'reminder_2d_sent_at')).toEqual({ reminder_7d_sent_at: null, reminder_2d_sent_at: null });
    // A date change rings through the reopening path (SAM.gov can move a deadline away and back).
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    const [, headline, why, opts] = raiseAdminAlertWithReopen.mock.calls[0];
    expect(opts.dedupeKey).toBe(`bid-desk:addendum:${bid.id}:sam:2026-11-12T19:00:00.000Z`);
    expect(headline).toBeTruthy();
    expect(why).toMatch(/^SAM\.gov changed this notice/);

    // The same version again changes nothing and rings nothing.
    raiseAdminAlertWithReopen.mockClear();
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([moved]), apiKey: 'test-key' })).toMatchObject({ refreshed: 0, rung: 0 });
    expect(raiseAdminAlertWithReopen).not.toHaveBeenCalled();

    // Moved away and back (B, C, B): each change owes a ring, and B's key goes through the reopening path again.
    await mockPg('bid_opportunities').where({ id: bid.id }).update({ needs_date_confirmation: false });
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-6', { responseDeadLine: '2026-11-19T14:00:00-05:00' })]), apiKey: 'test-key' });
    await mockPg('bid_opportunities').where({ id: bid.id }).update({ needs_date_confirmation: false });
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([moved]), apiKey: 'test-key' });
    expect(raiseAdminAlertWithReopen.mock.calls.map(([, , , o]) => o.dedupeKey)).toEqual([
      `bid-desk:addendum:${bid.id}:sam:2026-11-19T19:00:00.000Z`,
      `bid-desk:addendum:${bid.id}:sam:2026-11-12T19:00:00.000Z`,
    ]);
  });

  test('a confirmed date is never overwritten by a republished deadline; the bid is flagged instead', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-7')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: true, status: 'bid' });
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-7', { responseDeadLine: '2026-11-20T14:00:00-05:00' })]), apiKey: 'test-key' });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(new Date(bid.due_at).toISOString()).toBe('2026-11-05T19:00:00.000Z');
    expect(bid.due_confirmed).toBe(true);
    expect(bid.needs_date_confirmation).toBe(true);
    expect(bid.due_source_line).toBe('SAM.gov response deadline: 2026-11-20T14:00:00-05:00');
  });

  test('an unchanged notice never re-flags a date the operator typed', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-8')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id })
      .update({ due_at: new Date('2026-11-04T16:00:00Z'), due_confirmed: true, due_source_line: null });
    raiseAdminAlert.mockClear();
    const again = await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-8')]), apiKey: 'test-key' });
    expect(again).toMatchObject({ refreshed: 0, rung: 0 });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.needs_date_confirmation).toBe(false);
    expect(new Date(bid.due_at).toISOString()).toBe('2026-11-04T16:00:00.000Z');
  });

  test('a deadline SAM.gov moved into the past still flags the bid already filed; a new expired notice is not filed', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-9')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: true, status: 'bid' });
    const past = '2026-10-21T14:00:00-04:00';
    const result = await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-9', { responseDeadLine: past }), notice('n-10', { responseDeadLine: past })]), apiKey: 'test-key' });
    expect(result).toMatchObject({ filed: 0, refreshed: 1, skippedByReason: { deadline_passed: 1 } });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.needs_date_confirmation).toBe(true);
    expect(bid.due_source_line).toBe(`SAM.gov response deadline: ${past}`);
    expect(await samBids()).toHaveLength(1);
  });

  test('a deadline the notice no longer lists flags the bid once; an archived notice flags it once', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-11'), notice('n-12')]), apiKey: 'test-key' });
    const ids = Object.fromEntries((await samBids()).map((b) => [b.external_id, b.id]));
    await mockPg('bid_opportunities').whereIn('id', Object.values(ids)).update({ due_confirmed: true, status: 'bid' });
    raiseAdminAlertWithReopen.mockClear();

    const changed = [notice('n-11', { responseDeadLine: null }), notice('n-12', { active: 'No' })];
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch(changed), apiKey: 'test-key' })).toMatchObject({ refreshed: 2, rung: 2 });
    const removed = await mockPg('bid_opportunities').where({ id: ids['n-11'] }).first();
    expect(removed.needs_date_confirmation).toBe(true);
    expect(removed.source_due_at).toBeNull();
    expect(removed.due_source_line).toBe('SAM.gov no longer lists a response deadline');
    const archived = await mockPg('bid_opportunities').where({ id: ids['n-12'] }).first();
    expect(archived.needs_date_confirmation).toBe(true);
    expect(archived.source_active).toBe(false);
    expect(archived.due_source_line).toBe('SAM.gov no longer lists this notice as active');
    expect(raiseAdminAlertWithReopen.mock.calls.map(([, , , o]) => o.dedupeKey).sort()).toEqual([
      `bid-desk:addendum:${ids['n-11']}:sam:none`, `bid-desk:addendum:${ids['n-12']}:sam:inactive`,
    ].sort());

    // The operator reviews both; the same notices again change nothing.
    await mockPg('bid_opportunities').whereIn('id', Object.values(ids)).update({ needs_date_confirmation: false });
    raiseAdminAlertWithReopen.mockClear();
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch(changed), apiKey: 'test-key' })).toMatchObject({ refreshed: 0, rung: 0 });
    expect((await mockPg('bid_opportunities').whereIn('id', Object.values(ids)).where({ needs_date_confirmation: true })).length).toBe(0);
  });

  test('an open bid is re-read by notice id, so an archive outside the posted-date window still reaches it', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-13')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: true, status: 'bid' });
    // Date-filtered like the API: the posted-date search finds nothing new; only the by-id read returns the notice.
    const later = new Date('2026-10-29T12:00:00Z');
    const fetchImpl = jest.fn(async (url) => {
      const params = new URL(url).searchParams;
      const body = params.get('noticeid') === 'n-13'
        ? { totalRecords: 1, opportunitiesData: [notice('n-13', { active: 'No' })] }
        : { totalRecords: 0, opportunitiesData: [] };
      return { ok: true, status: 200, json: async () => body };
    });
    expect(await sam.runSamGovPoll({ now: later, fetchImpl, apiKey: 'test-key' })).toMatchObject({ refreshed: 1, rung: 1 });
    const byId = fetchImpl.mock.calls.map(([u]) => new URL(u).searchParams).find((p) => p.get('noticeid'));
    // The whole one-year range: the notice may have been posted long before it was filed here.
    expect(byId.get('postedFrom')).toBe('10/30/2025');
    expect(byId.get('ncode')).toBeNull();
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.source_active).toBe(false);
    expect(bid.needs_date_confirmation).toBe(true);

    // A closed notice is still re-read (it can be unarchived), but the unchanged closure rings nothing new.
    fetchImpl.mockClear();
    raiseAdminAlertWithReopen.mockClear();
    expect(await sam.runSamGovPoll({ now: later, fetchImpl, apiKey: 'test-key' })).toMatchObject({ refreshed: 0, rung: 0 });
    expect(fetchImpl.mock.calls.some(([u]) => new URL(u).searchParams.get('noticeid') === 'n-13')).toBe(true);

    // The operator confirms the date anyway: a closed notice still never reminds.
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ needs_date_confirmation: false, due_at: new Date('2026-11-01T16:00:00Z') });
    expect(await service.sendDueReminders({ now: later })).toBe(0);

    // SAM.gov unarchives it: the bid flags once as active again.
    const reopenedFetch = jest.fn(async (url) => {
      const body = new URL(url).searchParams.get('noticeid') === 'n-13'
        ? { totalRecords: 1, opportunitiesData: [notice('n-13', { active: 'Yes' })] }
        : { totalRecords: 0, opportunitiesData: [] };
      return { ok: true, status: 200, json: async () => body };
    });
    raiseAdminAlertWithReopen.mockClear();
    expect(await sam.runSamGovPoll({ now: later, fetchImpl: reopenedFetch, apiKey: 'test-key' })).toMatchObject({ refreshed: 1, rung: 1 });
    const back = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(back.source_active).toBe(true);
    expect(back.needs_date_confirmation).toBe(true);
    expect(raiseAdminAlertWithReopen.mock.calls.map(([, , , o]) => o.dedupeKey)).toContain(`bid-desk:addendum:${filed.id}:sam:reopened`);
  });

  test('the run stays inside the daily call budget, and a refusal mid re-read keeps the discovery results', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `q-${String(i).padStart(3, '0')}`);
    await mockPg('bid_opportunities').insert(ids.map((id) => ({ source: 'sam_gov', external_id: id, status: 'new', source_active: true })));
    // Default budget 10: 2 discovery calls, so 8 by-id reads.
    const ok = jest.fn(async (url) => {
      const id = new URL(url).searchParams.get('noticeid');
      const body = id ? { totalRecords: 1, opportunitiesData: [{ noticeId: id, type: 'Solicitation', active: 'Yes' }] } : { totalRecords: 1, opportunitiesData: [notice('d-1')] };
      return { ok: true, status: 200, json: async () => body };
    });
    await sam.runSamGovPoll({ now: NOW, fetchImpl: ok, apiKey: 'test-key' });
    expect(ok).toHaveBeenCalledTimes(10);
    expect((await cursorState()).refresh_after).toBe(ids[7]);

    // The key is refused (429) on the third by-id read: the new notice from discovery is still filed, and the next run
    // resumes after the last bid read.
    let byId = 0;
    const limited = jest.fn(async (url) => {
      const id = new URL(url).searchParams.get('noticeid');
      if (id && (byId += 1) === 3) return { ok: false, status: 429, json: async () => ({}) };
      const body = id ? { totalRecords: 1, opportunitiesData: [{ noticeId: id, type: 'Solicitation', active: 'Yes' }] } : { totalRecords: 1, opportunitiesData: [notice('d-2')] };
      return { ok: true, status: 200, json: async () => body };
    });
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: limited, apiKey: 'test-key' })).toMatchObject({ filed: 1, refreshFailed: 429 });
    expect((await mockPg('bid_opportunities').where({ external_id: 'd-2' })).length).toBe(1);
    const readIds = limited.mock.calls.map(([u]) => new URL(u).searchParams.get('noticeid')).filter(Boolean);
    expect((await cursorState()).refresh_after).toBe(readIds[1]);

    // Any other failure (a 500 on one notice) is also a failed run, but moves past that bid so it cannot hold back
    // every bid after it.
    byId = 0;
    const broken = jest.fn(async (url) => {
      const id = new URL(url).searchParams.get('noticeid');
      if (id && (byId += 1) === 1) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ totalRecords: 0, opportunitiesData: [] }) };
    });
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: broken, apiKey: 'test-key' })).toMatchObject({ refreshFailed: 500 });
    const brokenIds = broken.mock.calls.map(([u]) => new URL(u).searchParams.get('noticeid')).filter(Boolean);
    expect((await cursorState()).refresh_after).toBe(brokenIds[0]);
  });

  test('an owed closure bell survives a date confirmed before it rings; an owed deadline bell does not', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-41'), notice('n-42')]), apiKey: 'test-key' });
    const ids = Object.fromEntries((await samBids()).map((b) => [b.external_id, b.id]));
    await mockPg('bid_opportunities').whereIn('id', Object.values(ids)).update({ due_confirmed: true, status: 'bid' });
    raiseAdminAlertWithReopen.mockRejectedValueOnce(new Error('bell down')).mockRejectedValueOnce(new Error('bell down'));
    const changed = [notice('n-41', { active: 'No' }), notice('n-42', { responseDeadLine: '2026-11-12T14:00:00-05:00' })];
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch(changed), apiKey: 'test-key' })).toMatchObject({ refreshed: 2, rung: 0 });
    // The operator confirms both dates before the next sweep.
    await mockPg('bid_opportunities').whereIn('id', Object.values(ids)).update({ needs_date_confirmation: false });
    raiseAdminAlertWithReopen.mockClear();
    expect(await service.deliverOwedAlerts()).toBe(1);
    expect(raiseAdminAlertWithReopen.mock.calls.map(([, , , o]) => o.dedupeKey)).toEqual([`bid-desk:addendum:${ids['n-41']}:sam:inactive`]);
  });

  test('a deadline removed before anyone confirmed it clears the date, so no reminder runs for it', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-31')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    expect(filed.due_at).not.toBeNull();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: false });
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-31', { responseDeadLine: null })]), apiKey: 'test-key' });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.due_at).toBeNull();
    expect(bid.source_due_at).toBeNull();
    expect(bid.needs_date_confirmation).toBe(true);
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ needs_date_confirmation: false, due_confirmed: true });
    expect(await service.sendDueReminders({ now: NOW })).toBe(0);
  });

  test('the by-id refresh rotates through every open bid in batches', async () => {
    const ids = Array.from({ length: sam.REFRESH_LIMIT + 3 }, (_, i) => `r-${String(i).padStart(3, '0')}`);
    await mockPg('bid_opportunities').insert(ids.map((id) => ({ source: 'sam_gov', external_id: id, status: 'new', source_active: true })));
    const read = async () => {
      // Answers each by-id read with that notice, unchanged.
      const fetchImpl = jest.fn(async (url) => {
        const id = new URL(url).searchParams.get('noticeid');
        const body = id ? { totalRecords: 1, opportunitiesData: [{ noticeId: id, type: 'Solicitation', active: 'Yes' }] } : { totalRecords: 0, opportunitiesData: [] };
        return { ok: true, status: 200, json: async () => body };
      });
      await sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' });
      return fetchImpl.mock.calls.map(([u]) => new URL(u).searchParams.get('noticeid')).filter(Boolean);
    };
    // A role-backed key (budget raised): the batch is the refresh cap.
    process.env.SAM_GOV_DAILY_CALLS = '1000';
    const first = await read();
    expect(first).toEqual(ids.slice(0, sam.REFRESH_LIMIT));
    expect((await cursorState()).refresh_after).toBe(ids[sam.REFRESH_LIMIT - 1]);
    expect(await read()).toEqual(ids.slice(sam.REFRESH_LIMIT));
    expect((await cursorState()).refresh_after).toBeNull();
    expect(await read()).toEqual(ids.slice(0, sam.REFRESH_LIMIT));
    delete process.env.SAM_GOV_DAILY_CALLS;
  });

  test('a filed notice that becomes an award notice outside the area still reaches its bid', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-14')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: true, status: 'bid' });
    const award = notice('n-14', { type: 'Award Notice', placeOfPerformance: { state: { code: 'GA' }, zip: '30301' } });
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([award]), apiKey: 'test-key' })).toMatchObject({ refreshed: 1, rung: 1 });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.source_active).toBe(false);
    expect(bid.needs_date_confirmation).toBe(true);
    expect(bid.location).toBe('GA 30301');
  });

  test('an open bid whose notice SAM.gov no longer returns is flagged once', async () => {
    await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-15')]), apiKey: 'test-key' });
    const [filed] = await samBids();
    await mockPg('bid_opportunities').where({ id: filed.id }).update({ due_confirmed: true, status: 'bid' });
    raiseAdminAlertWithReopen.mockClear();
    const gone = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({ error: 'No Data found' }) }));
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: gone, apiKey: 'test-key' })).toMatchObject({ unreachable: 1, rung: 1 });
    const bid = await mockPg('bid_opportunities').where({ id: filed.id }).first();
    expect(bid.source_active).toBe(false);
    expect(bid.needs_date_confirmation).toBe(true);
    expect(bid.due_source_line).toMatch(/^SAM\.gov no longer returns this notice/);
    expect(raiseAdminAlertWithReopen.mock.calls[0][3].dedupeKey).toBe(`bid-desk:addendum:${filed.id}:sam:unreachable`);

    raiseAdminAlertWithReopen.mockClear();
    expect(await sam.runSamGovPoll({ now: NOW, fetchImpl: gone, apiKey: 'test-key' })).toMatchObject({ unreachable: 0, rung: 0 });
    expect(raiseAdminAlertWithReopen).not.toHaveBeenCalled();
  });

  test('a cursor older than a year is clamped to the API window', async () => {
    await mockPg('system_settings').insert({ key: sam.CURSOR_KEY, value: JSON.stringify({ from: '2024-01-01' }), category: 'bid_desk' });
    const fetchImpl = fakeFetch([]);
    await sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' });
    expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get('postedFrom')).toBe('10/23/2025');
    expect(await cursor()).toBe('2026-10-21');
  });

  test('a no-data answer (HTTP 404) for one code is an empty result; the other code still files', async () => {
    const fetchImpl = jest.fn(async (url) => (new URL(url).searchParams.get('ncode') === sam.NAICS_CODES[0]
      ? { ok: true, status: 200, json: async () => ({ totalRecords: 1, opportunitiesData: [notice('n-5')] }) }
      : { ok: false, status: 404, json: async () => ({ error: 'No Data found' }) }));
    const result = await sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' });
    expect(result).toMatchObject({ read: 1, filed: 1, rung: 1 });
    expect(await cursor()).toBe('2026-10-21');
  });

  test('an API error leaves the cursor and files nothing', async () => {
    await mockPg('system_settings').insert({ key: sam.CURSOR_KEY, value: JSON.stringify({ from: '2026-10-10' }), category: 'bid_desk' });
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await expect(sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' })).rejects.toThrow('HTTP 503');
    const url = new URL(fetchImpl.mock.calls[0][0]);
    expect(url.searchParams.get('postedFrom')).toBe('10/10/2026');
    expect(url.searchParams.get('postedTo')).toBe('10/22/2026');
    expect(await cursor()).toBe('2026-10-10');
    expect(await samBids()).toHaveLength(0);
  });

  test('discovery never goes past the call budget: the run fails and the cursor stays', async () => {
    await mockPg('system_settings').insert({ key: sam.CURSOR_KEY, value: JSON.stringify({ from: '2026-10-10' }), category: 'bid_desk' });
    // The lowest budget (2, one call per code) with a first code that needs three full pages.
    process.env.SAM_GOV_DAILY_CALLS = '2';
    try {
      const page = Array.from({ length: sam.PAGE_LIMIT }, (_, i) => ({ noticeId: `b-${i}`, type: 'Solicitation', active: 'Yes' }));
      const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ totalRecords: 3 * sam.PAGE_LIMIT, opportunitiesData: page }) }));
      await expect(sam.runSamGovPoll({ now: NOW, fetchImpl, apiKey: 'test-key' })).rejects.toThrow('HTTP call_budget');
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(await samBids()).toHaveLength(0);
      expect(await cursor()).toBe('2026-10-10');
    } finally {
      delete process.env.SAM_GOV_DAILY_CALLS;
    }
  });

  describe('API key reminder', () => {
    const run = (day, apiKey = 'sample-key-one') => samKey.remindSamKeyExpiry({ now: new Date(`${day}T12:25:00Z`), apiKey });
    const seen = async () => (await mockPg('system_settings').where({ key: samKey.SETTING_KEY }).first('value'))?.value;
    beforeEach(() => mockPg('system_settings').where({ key: samKey.SETTING_KEY }).del());

    test('the first key counts from 2026-10-23: quiet at 15 days, rings at 14 with one key', async () => {
      expect(await run('2027-01-06')).toEqual({ expiresOn: '2027-01-21', rang: false });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      expect(await run('2027-01-07')).toEqual({ expiresOn: '2027-01-21', rang: true });
      const [category, spec, opts] = raiseAdminAlert.mock.calls[0];
      expect([category, opts.dedupeKey]).toEqual(['system', 'bid-desk:sam-key:2027-01-21']);
      expect(spec.why).toContain('Jan 21');
      expect(await seen()).not.toContain('sample-key-one');
    });

    test('a new key closes the open bell and starts a new 90 days', async () => {
      await run('2027-01-07');
      await mockPg('notifications').insert({
        recipient_type: 'admin', category: 'system', title: 'Sample', metadata: JSON.stringify({ dedupeKey: 'bid-desk:sam-key:2027-01-21' }),
      });
      raiseAdminAlert.mockClear();
      expect(await run('2027-01-10', 'sample-key-two')).toEqual({ expiresOn: '2027-04-10', rang: false });
      expect(raiseAdminAlert).not.toHaveBeenCalled();
      const bell = await mockPg('notifications').whereRaw("metadata->>'dedupeKey' = 'bid-desk:sam-key:2027-01-21'").first('metadata');
      expect(String(bell.metadata.autoCleared)).toBe('true');
    });

    test('the poll runs the reminder first, so a key that has already ended still rings', async () => {
      const refused = jest.fn(async () => ({ ok: false, status: 403 }));
      await expect(sam.runSamGovPoll({ now: new Date('2027-01-22T12:25:00Z'), fetchImpl: refused, apiKey: 'sample-key-one' })).rejects.toThrow('HTTP 403');
      expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey)).toEqual(['bid-desk:sam-key:2027-01-21']);
    });

    test('a failed reminder never stops the poll', async () => {
      raiseAdminAlert.mockRejectedValue(new Error('bell down'));
      const refused = jest.fn(async () => ({ ok: false, status: 403 }));
      await expect(sam.runSamGovPoll({ now: new Date('2027-01-10T12:25:00Z'), fetchImpl: refused, apiKey: 'sample-key-one' })).rejects.toThrow('HTTP 403');
      expect(refused).toHaveBeenCalled();
    });
  });

  describe('automatic dates', () => {
    test('a new notice with a response deadline is filed with the date confirmed; a notice with none is not', async () => {
      await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-60'), notice('n-61', { responseDeadLine: null })]), apiKey: 'test-key' });
      const bids = await samBids();
      expect(bids.find((b) => b.external_id === 'n-60')).toMatchObject({ due_confirmed: true, needs_date_confirmation: false });
      expect(bids.find((b) => b.external_id === 'n-61')).toMatchObject({ due_at: null, due_confirmed: false });
    });

    test('a deadline SAM.gov moves later still flags the confirmed date and never overwrites it', async () => {
      await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-63')]), apiKey: 'test-key' });
      await sam.runSamGovPoll({ now: NOW, fetchImpl: fakeFetch([notice('n-63', { responseDeadLine: '2026-11-20T14:00:00-05:00' })]), apiKey: 'test-key' });
      const [bid] = await samBids();
      expect(new Date(bid.due_at).toISOString()).toBe('2026-11-05T19:00:00.000Z');
      expect(bid).toMatchObject({ due_confirmed: true, needs_date_confirmation: true });
    });
  });
});
