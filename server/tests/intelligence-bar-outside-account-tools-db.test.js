/**
 * The outside-account look-ups against real Postgres: made-up bank and IndexNow rows, and stand-ins for the companies
 * themselves. No network call. What they must hold: nothing is changed, nothing they return can move money, and an account
 * that is not connected or does not answer says so.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockMercury = { configured: true, getBalance: jest.fn(), listRequests: jest.fn(), listTransactions: jest.fn(), requestSendMoney: jest.fn() };
jest.mock('../services/mercury-client', () => ({ createClient: () => mockMercury }));
const mockYoutube = { isYouTubeConfigured: jest.fn(() => true), fetchYouTubeChannelStats: jest.fn() };
jest.mock('../services/youtube-api', () => mockYoutube);
const mockPaid = jest.fn();
jest.mock('../services/ads/lsa-paid-leads', () => ({ loadPaidLeads: mockPaid }));
const mockPostmaster = { getConfiguredDomains: () => ['one.example.com', 'two.example.com'], getComplianceStatus: jest.fn(), querySpamStats: jest.fn() };
jest.mock('../services/email/postmaster-tools', () => mockPostmaster);

const { etDateString, addETDays } = require('../utils/datetime-et');
const { OUTSIDE_ACCOUNT_TOOLS, executeOutsideAccountTool: ask } = require('../services/intelligence-bar/outside-account-tools');
const { FULL_ACCESS_READ_TOOL_NAMES } = require('../services/intelligence-bar/write-gates');

const NOW = new Date();
const ago = (back) => addETDays(NOW, -back);

test('the bank ones are the owner login only, and every tool is a read', () => {
  expect(['get_bank_accounts', 'get_mercury_account'].every((name) => FULL_ACCESS_READ_TOOL_NAMES.has(name))).toBe(true);
  expect(OUTSIDE_ACCOUNT_TOOLS.map(({ name }) => name).filter((name) => !name.startsWith('get_'))).toEqual([]);
});

test('Sticker Mule: past orders only, one GET, no address, and nothing is ordered', async () => {
  const before = process.env.STICKERMULE_API_KEY;
  const fetching = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, text: async () => JSON.stringify({ orders: [
    { number: 'R1', state: 'complete', paymentState: 'paid', shipmentState: 'delivered', placedAt: '2026-12-01T00:00:00Z', currency: 'USD', total: 318.4, address: { street: '1 Example St' } }] }) });
  delete process.env.STICKERMULE_API_KEY;
  expect(await ask('get_sticker_mule_orders')).toMatchObject({ configured: false });
  process.env.STICKERMULE_API_KEY = 'test';
  const answer = await ask('get_sticker_mule_orders');
  expect(answer).toEqual({ orders: [{ number: 'R1', placed_at: '2026-12-01T00:00:00Z', status: 'complete', payment: 'paid', shipping: 'delivered', total: 318.4, currency: 'USD' }] });
  expect(fetching.mock.calls.map(([, { method }]) => method)).toEqual(['GET']);
  fetching.mockRestore();
  if (before === undefined) delete process.env.STICKERMULE_API_KEY; else process.env.STICKERMULE_API_KEY = before;
});

test('Mercury: dollars, only the days asked for, no ids, and no money moves', async () => {
  mockMercury.getBalance.mockResolvedValue({ availableCents: 123456, routingNumber: '000000000' });
  mockMercury.listRequests.mockResolvedValue([
    { requestId: 'r1', recipientId: 'x', status: 'pendingApproval', amountCents: 5000, memo: 'Example', createdAt: ago(2).toISOString() },
    { requestId: 'r2', status: 'approved', amountCents: 9900, memo: 'Old', createdAt: ago(60).toISOString() },
  ]);
  mockMercury.listTransactions.mockResolvedValue([{ id: 't1', counterpartyId: 'c', status: 'sent', amountCents: 5001, isOutbound: true, externalMemo: 'Example', note: null, createdAt: ago(1).toISOString(), postedAt: null, failedAt: null, hasReturn: false }]);
  const answer = await ask('get_mercury_account', { days: 30 });
  expect(mockMercury.listTransactions).toHaveBeenCalledWith({ start: etDateString(ago(30)) });
  expect(answer).toMatchObject({ available: 1234.56, requests: [{ amount: 50, status: 'pendingApproval' }], transactions: [{ amount: 50.01, direction: 'out' }], more: false });
  expect(JSON.stringify(answer)).not.toMatch(/routing|counterparty|recipient|r1|t1/);
  expect(mockMercury.requestSendMoney).not.toHaveBeenCalled();
});

test('an account that is not connected says so, and one that fails never echoes why', async () => {
  mockMercury.configured = false;
  expect(await ask('get_mercury_account')).toEqual({ configured: false, message: 'Mercury is not connected to the portal.' });
  mockMercury.configured = true;
  mockMercury.getBalance.mockRejectedValue(new Error('secret detail'));
  expect(await ask('get_mercury_account')).toEqual({ error: 'That account could not be read right now.' });
  mockPaid.mockResolvedValue(null);
  expect(await ask('get_local_services_ads_results')).toMatchObject({ configured: false });
  mockYoutube.fetchYouTubeChannelStats.mockResolvedValue({ configured: false, totals: null, videos: [] });
  expect((await ask('get_youtube_stats')).error).toMatch(/YouTube did not answer/);
});

test('Mercury: a refused approval list keeps the balance, a refused key is named, and any other failure is an error', async () => {
  const refused = (status) => Object.assign(new Error('secret detail'), { kind: 'auth', status });
  mockMercury.configured = true;
  mockMercury.getBalance.mockResolvedValue({ availableCents: 100 });
  mockMercury.listTransactions.mockResolvedValue([]);
  mockMercury.listRequests.mockRejectedValue(refused(403));
  expect(await ask('get_mercury_account')).toEqual({
    available: 1, requests: null, requests_note: expect.stringMatching(/does not let this key/), transactions: [], more: false,
  });
  mockMercury.listRequests.mockRejectedValue(Object.assign(new Error('secret detail'), { kind: 'unknown' }));
  expect(await ask('get_mercury_account')).toEqual({ error: 'That account could not be read right now.' });
  mockMercury.listRequests.mockResolvedValue([]);
  mockMercury.getBalance.mockRejectedValue(refused(401));
  const { error } = await ask('get_mercury_account');
  expect(error).toMatch(/^Mercury refused the key \(HTTP 401\)/);
  expect(error).not.toMatch(/secret/);
});

test('Local Services Ads leaves out the leads one by one', async () => {
  mockPaid.mockResolvedValue({ since: 'a', until: 'b', weekBudget: 1, total: { leads: 2 }, byArea: [], byLine: [], leads: [{ name: 'Example' }] });
  expect(Object.keys(await ask('get_local_services_ads_results', { days: 7 }))).toEqual(['since', 'until', 'week_budget', 'total', 'by_area', 'by_service']);
  expect(mockPaid).toHaveBeenLastCalledWith({ days: 7 });
});

test('Postmaster: one domain Google refuses does not hide the other', async () => {
  mockPostmaster.getComplianceStatus.mockImplementation(async (domain) => (domain.startsWith('one') ? { ok: true, compliant: true, failing: [] } : { ok: false, scopeMissing: true }));
  mockPostmaster.querySpamStats.mockResolvedValue({ ok: true, status: 'healthy', latestRate: 0.0002, maxRate: 0.0004, points: [] });
  const { domains } = await ask('get_gmail_reputation');
  expect(domains[0]).toMatchObject({ compliant: true, spam_status: 'healthy' });
  expect(domains[0].not_read).toBeUndefined();
  expect(domains[1]).toMatchObject({ spam_status: 'healthy', not_read: 'Postmaster access is not connected.' });
});

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('against real rows', () => {
  let db;
  const tag = `QZ${Date.now()}`;
  beforeAll(async () => {
    db = require('../models/db');
    const line = (back, description, amount, direction) => ({ txn_date: etDateString(ago(back)), description: `${tag} ${description}`, amount, direction, account_label: 'Example checking', account_type: 'bank', row_hash: `${tag}${description}`, source: 'plaid' });
    await db('bank_transactions').insert([line(1, 'STORE 100%', 20.5, 'debit'), line(2, 'DEPOSIT', 99, 'credit'), line(90, 'OLD', 5, 'debit')]);
    await db('content_index_status').insert([
      { url: `https://example.com/${tag}/a/`, indexnow_submitted_at: ago(1), indexnow_status: 'ok', indexnow_submit_count: 1 },
      { url: `https://example.com/${tag}/b/`, indexnow_status: 'rejected', indexnow_last_error: '403', indexnow_submit_count: 2 },
    ]);
  });
  afterAll(async () => {
    await db('bank_transactions').where('description', 'like', `${tag}%`).del();
    await db('content_index_status').where('url', 'like', `%${tag}%`).del();
    await db.destroy();
  });

  test('the bank feed finds lines by words, days and direction, and a % is only a %', async () => {
    const lines = async (input) => (await ask('get_bank_accounts', input)).transactions.map((row) => [row.description.replace(`${tag} `, ''), row.amount, row.direction]);
    expect(await lines({ search: tag })).toEqual([['STORE 100%', 20.5, 'out'], ['DEPOSIT', 99, 'in']]);
    expect(await lines({ search: tag, direction: 'in' })).toEqual([['DEPOSIT', 99, 'in']]);
    expect(await lines({ search: tag, days: 120 })).toHaveLength(3);
    expect(await lines({ search: '100%' })).toEqual([['STORE 100%', 20.5, 'out']]);
    expect(await lines({ search: `${tag}%OLD`, days: 120 })).toEqual([]);
  });

  test('IndexNow lists a page that never got through, though it has no time saved', async () => {
    const answer = await ask('get_indexnow_status', { search: tag });
    expect(answer.pages.map(({ status, error, tries }) => [status, error, tries])).toEqual([['rejected', '403', 2], ['ok', null, 1]]);
    expect(answer.not_accepted).toBe(1);
  });
});
