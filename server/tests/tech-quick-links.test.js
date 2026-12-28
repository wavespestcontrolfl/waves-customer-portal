// Quick Links for technicians (owner 2026-12-21): what a technician login may mint, for whom, and what stays off.
// Real router and the real tech-quick-links service; the ownership predicate and the link builders are mocked, so each
// refusal is proven to happen before anything is minted.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockOwn = [];
let account = [];
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((x) => x);
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return fn;
});
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, res, next) => {
    const role = { tech: 'technician', admin: 'admin' }[String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')];
    if (!role) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = { id: `${role}-1`, role };
    req.technicianId = req.technician.id;
    req.techRole = role;
    return next();
  },
}));
jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: (req) => req.techRole === 'technician',
  technicianServicesCustomer: jest.fn(async (req, id) => req.techRole !== 'technician' || mockOwn.includes(id)),
  technicianCustomerIdsSubquery: jest.fn(() => 'OWN_ROUTE'),
  technicianCurrentVisitFilter: jest.fn((req, q) => q),
}));
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('@anthropic-ai/sdk', () => (function Anthropic() { return { messages: { create: jest.fn() } }; }));
const mockSend = jest.fn(async () => ({ sent: true, sid: 'SMsynthetic' }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...a) => mockSend(...a) }));
const mockEmailAsk = jest.fn();
jest.mock('../services/review-request', () => ({ sendGatedAsk: (...a) => mockEmailAsk(...a), findInlineAwaitingEmail: jest.fn(async () => null), sendInlineEmailCopy: jest.fn() }));
jest.mock('../services/composer-customer-links', () => {
  const actual = jest.requireActual('../services/composer-customer-links');
  const made = (kind) => jest.fn(async () => ({ url: `portal.wavespestcontrol.com/l/${kind}`, line: `Link: ${kind}`, balance: { total: 120 } }));
  return {
    ...actual,
    buildReviewRequestLink: made('review'), buildPayBalanceLink: made('pay'), buildLatestEstimateLink: made('estimate'),
    buildReferralLink: made('referral'), buildAutopaySetupLink: made('autopay'), buildCardRequestLink: made('card'),
    buildServiceReportLink: made('report'), buildContractSigningLink: made('contract'), buildStatementLink: made('statement'),
    buildReceiptLink: made('receipt'),
  };
});
jest.mock('../services/reschedule-link', () => ({ buildRescheduleLink: jest.fn(), smsLineFor: jest.fn(() => '') }));
const mockOpenMove = jest.fn(async () => ({ id: 'move-1' }));
jest.mock('../services/customer-moves', () => ({ openMoveForCustomer: (...a) => mockOpenMove(...a), movingLinkFor: async () => 'https://portal.wavespestcontrol.com/moving/x' }));
const mockAudit = jest.fn(async () => {});
jest.mock('../services/audit-log', () => ({ ...jest.requireActual('../services/audit-log'), recordAuditEvent: (...a) => mockAudit(...a) }));

const express = require('express');
const db = require('../models/db');
const links = require('../services/composer-customer-links');
const { buildRescheduleLink } = require('../services/reschedule-link');
const { technicianTextLinkRefusal, productLabelLinks } = require('../services/tech-quick-links');
const router = require('../routes/admin-communications');

const MINE = '11111111-2222-4333-8444-555555555555';
const SIBLING = '22222222-2222-4333-8444-555555555555';
const PHONE = '+15551234567';
const GATE = 'GATE_TECH_QUICK_LINK_TEXTS';
const BUILDERS = Object.values(links).filter((fn) => jest.isMockFunction(fn));

// customers: first() is the picked record; select() is the account's ids, or the own-route ones when the query was cut.
function customers() {
  const q = { cut: false };
  for (const m of ['where', 'whereNull', 'whereRaw', 'orWhere', 'orderBy', 'limit']) q[m] = jest.fn(() => q);
  q.whereIn = jest.fn((_col, ids) => { if (ids === 'OWN_ROUTE') q.cut = true; return q; });
  q.first = jest.fn(async () => ({ id: MINE, account_id: 'acct', phone: PHONE, first_name: 'Avery' }));
  q.select = jest.fn(async () => account.filter((id) => !q.cut || mockOwn.includes(id)).map((id) => ({ id, first_name: 'Avery' })));
  return q;
}
function visits(rows) {
  const q = {};
  for (const m of ['where', 'whereIn', 'whereNot', 'whereNull', 'orderBy', 'limit', 'offset']) q[m] = jest.fn(() => q);
  q.select = jest.fn(async () => rows);
  q.first = jest.fn(async () => rows[0] || null);
  return q;
}

async function call(path, body, token = 'tech') {
  const app = express();
  app.use(express.json());
  app.use('/c', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/c/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((done) => server.close(done));
  }
}
const mint = (kind, more = {}, token = 'tech') => call('customer-link', { phone: PHONE, customerId: MINE, kind, use: 'code', ...more }, token);
const nothingMade = () => { for (const fn of BUILDERS) expect(fn).not.toHaveBeenCalled(); };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[GATE];
  mockOwn = [MINE];
  account = [MINE, SIBLING];
  db.mockImplementation((table) => (table === 'customers' ? customers() : visits([])));
});
afterAll(() => { delete process.env[GATE]; });

describe('a technician makes a link only for their own customer', () => {
  test.each(['customer-link', 'reschedule-link', 'reservice-link', 'moving-link'])('%s: someone else\'s customer is 404 and nothing is read or made', async (path) => {
    mockOwn = [];
    const res = await call(path, { phone: PHONE, customerId: MINE, kind: 'pay_balance', use: 'code' });
    expect(res.status).toBe(404);
    expect(db).not.toHaveBeenCalled();
    expect(mockOpenMove).not.toHaveBeenCalled();
    nothingMade();
  });

  test.each([undefined, '', 'not-an-id'])('no usable customer id (%p) is refused: a phone number alone never finds one', async (customerId) => {
    for (const path of ['customer-link', 'reschedule-link', 'reservice-link', 'moving-link']) {
      expect((await call(path, { phone: PHONE, customerId, kind: 'pay_balance', use: 'code' })).status).toBe(403);
    }
    expect(db).not.toHaveBeenCalled();
    nothingMade();
  });

  test('a household record that is not on their route is left out of the link; the office keeps the whole account', async () => {
    await mint('pay_balance');
    expect(links.buildPayBalanceLink).toHaveBeenLastCalledWith([MINE]);
    await mint('pay_balance', { use: undefined }, 'admin');
    expect(links.buildPayBalanceLink).toHaveBeenLastCalledWith([MINE, SIBLING]);
  });
});

describe('links to pages with prices (owner 2026-12-23: technicians may see prices)', () => {
  const KINDS = ['estimate', 'receipt', 'statement', 'contract', 'card_request'];
  beforeEach(() => { account = [MINE]; });
  test.each(KINDS)('%s: a technician texts it while the switch is on; never a code, and nothing while it is off', async (kind) => {
    expect((await mint(kind, { use: 'text' })).status).toBe(403);
    process.env[GATE] = 'true';
    expect((await mint(kind, { use: 'code' })).status).toBe(403);
    nothingMade();
    const res = await mint(kind, { use: 'text' });
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/\/l\//);
  });

  test('a technician\'s card request never secures the visit from a saved card; the office\'s may', async () => {
    process.env[GATE] = 'true';
    await mint('card_request', { use: 'text' });
    expect(links.buildCardRequestLink).toHaveBeenLastCalledWith(null, { skipAutoSecure: true });
    await mint('card_request', { use: 'text' }, 'admin');
    expect(links.buildCardRequestLink).toHaveBeenLastCalledWith(null);
  });

  test('a technician\'s statement link needs the picked customer\'s own number, so it cannot reach another payer', async () => {
    process.env[GATE] = 'true';
    const other = { use: 'text', phone: '+15559990000' };
    expect((await mint('statement', other)).status).toBe(400);
    expect(links.buildStatementLink).not.toHaveBeenCalled();
    await mint('statement', other, 'admin');
    expect(links.buildStatementLink).toHaveBeenCalled();
  });
});

describe('the texting switch', () => {
  test('off: a link for a text is refused and nothing is made; a code works', async () => {
    expect((await mint('review_request', { use: 'text' })).status).toBe(403);
    expect((await mint('review_request', { use: undefined })).status).toBe(403);
    nothingMade();
    expect((await mint('review_request')).status).toBe(200);
  });

  test('on: the technician gets the line to text', async () => {
    process.env[GATE] = 'true';
    const res = await mint('review_request', { use: undefined });
    expect(res.status).toBe(200);
    expect(res.body.line).toBe('Link: review');
  });

  test.each(['email', 'both'])('channel %s sends an email, so a technician is refused with the switch on or off', async (channel) => {
    for (const value of ['', 'true']) {
      process.env[GATE] = value;
      expect((await mint('review_request', { use: 'text', channel })).status).toBe(403);
    }
    expect(mockEmailAsk).not.toHaveBeenCalled();
    nothingMade();
  });

  test('off: POST /sms refuses a technician\'s text that carries a customer link, before any send', async () => {
    const res = await call('sms', { to: PHONE, customerId: MINE, body: 'Pay here: https://portal.wavespestcontrol.com/pay/abcdefghijklmnop1234' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not turned on for technicians/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('which texts the off switch stops', () => {
  const tech = { techRole: 'technician' };
  const refusal = (body, more = {}, req = tech) => technicianTextLinkRefusal(req, { body, ...more });
  test.each([
    'On my way, about 10 minutes.',
    'Sign in here: portal.wavespestcontrol.com/login?next=%2F%3Ftab%3Dvisits',
    'Pick a time: https://portal.wavespestcontrol.com/book?service=pest_control',
    'More here: https://www.wavespestcontrol.com/quote/',
    'The label: https://labels.example.com/product.pdf',
  ])('goes through: %s', async (body) => { expect(await refusal(body)).toBeNull(); });

  test.each([
    'https://portal.wavespestcontrol.com/l/abc234xyz9',
    'portal.wavespestcontrol.com/estimate/abcdefghijklmnop',
    'Book portal.wavespestcontrol.com/book or see https://portal.wavespestcontrol.com/appointment/abcdefghijklmnopqrst',
  ])('is refused: %s', async (body) => { expect(await refusal(body)).toMatch(/not turned on/); });

  test('a review row is refused; the switch, the office and an untouched Agent Review draft are not stopped', async () => {
    const body = 'https://portal.wavespestcontrol.com/l/abc234xyz9';
    expect(await refusal('Thanks', { reviewRequestId: 'r1' })).toMatch(/not turned on/);
    expect(await refusal(body, {}, { techRole: 'admin' })).toBeNull();
    expect(await refusal(body, { agentDecisionId: 'd1', agentDraft: body })).toBeNull();
    expect(await refusal(`${body} hi`, { agentDecisionId: 'd1', agentDraft: body })).toMatch(/not turned on/);
    process.env[GATE] = 'true';
    expect(await refusal(body)).toBeNull();
  });
});

describe('what a code answers and changes', () => {
  test.each(['tech', 'admin'])('%s: only the link, never a balance, a name or a sibling', async (token) => {
    expect((await mint('pay_balance', {}, token)).body).toEqual({ kind: 'pay_balance', url: 'portal.wavespestcontrol.com/l/pay' });
  });

  test('a technician\'s link is recorded with who, which customer and what; the office\'s is not', async () => {
    await mint('referral', {}, 'admin');
    expect(mockAudit).not.toHaveBeenCalled();
    await mint('referral');
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ actor_id: 'technician-1', resource_id: MINE, metadata: { kind: 'referral', use: 'code' } }));
  });

  test('Auto Pay is never turned on from a saved card by a technician\'s tap or by showing a code', async () => {
    account = [MINE];
    for (const token of ['tech', 'admin']) {
      await mint('autopay_setup', {}, token);
      expect(links.buildAutopaySetupLink).toHaveBeenLastCalledWith(MINE, { allowAutoSecure: false });
    }
    await mint('autopay_setup', { use: undefined }, 'admin');
    expect(links.buildAutopaySetupLink).toHaveBeenLastCalledWith(MINE);
  });

  test('reschedule: a technician gets the plain link and never the office approval to move inside the notice window', async () => {
    db.mockImplementation((table) => (table === 'customers' ? customers() : visits([{ id: 'v1', customer_id: MINE, status: 'confirmed', scheduled_date: '2099-01-05', window_start: '09:00' }])));
    buildRescheduleLink.mockResolvedValue({ url: null, tooSoonToMove: true });
    expect((await call('reschedule-link', { phone: PHONE, customerId: MINE, use: 'code' })).status).toBe(409);
    expect(buildRescheduleLink).toHaveBeenCalledTimes(1);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe('product labels', () => {
  const PRODUCTS = [
    { id: 'p1', name: 'Alpha', active_ingredient: 'bifenthrin', tech_selectable: true, label_url: 'https://x.example/a.pdf', sds_url: 'https://x.example/a-sds.pdf' },
    { id: 'p2', name: 'Beta', tech_selectable: true, label_url: '/labels/beta.pdf', sds_url: null },
    { id: 'p3', name: 'Gamma', tech_selectable: true, label_url: '/admin/gamma.pdf', sds_url: 'gamma.pdf' },
    { id: 'p4', name: 'Delta', tech_selectable: false, label_url: 'https://x.example/d.pdf', sds_url: null },
  ];
  // The query applies its own filter, so a technician's list is proven by its rows.
  const catalog = () => {
    let filter = {};
    const q = { where: jest.fn((f) => { filter = f; return q; }), orderBy: jest.fn(() => q),
      select: jest.fn(async () => PRODUCTS.filter((p) => filter.tech_selectable === undefined || p.tech_selectable === filter.tech_selectable)) };
    db.mockImplementation(() => q);
    return q;
  };

  test('a technician: only products they can pick, label then safety sheet, our own label files as full links', async () => {
    const q = catalog();
    const rows = await productLabelLinks();
    expect(q.where).toHaveBeenCalledWith({ active: true, tech_selectable: true });
    expect(rows.map((r) => [r.key, r.category, r.name, r.description])).toEqual([
      ['label-p1', 'labels', 'Alpha label', undefined], ['sds-p1', 'labels', 'Alpha safety sheet', undefined], ['label-p2', 'labels', 'Beta label', undefined],
    ]);
    expect(rows[2].url).toMatch(/^https?:\/\/[^/]+\/labels\/beta\.pdf$/);
  });

  test('the office: every active product, the ones technicians cannot pick marked', async () => {
    const q = catalog();
    const rows = await productLabelLinks({ office: true });
    expect(q.where).toHaveBeenCalledWith({ active: true });
    expect(rows.filter((r) => r.description).map((r) => [r.key, r.description])).toEqual([['label-p4', 'Office only: technicians cannot pick this product']]);
  });

  test('a label file is not a customer link, a pay page reached through its path is', async () => {
    const req = { techRole: 'technician' };
    delete process.env[GATE];
    const say = (body) => technicianTextLinkRefusal(req, { body });
    expect(await say('Here is the label: https://portal.wavespestcontrol.com/labels/beta.pdf')).toBeNull();
    expect(await say('See https://portal.wavespestcontrol.com/labels/../pay/abc123')).toMatch(/not turned on/);
  });
});
