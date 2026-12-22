// Technician texting scope (owner 2026-10-02; codex #5568 r2 P1): a technician
// reads and sends texts only with customers on their own current/recent route.
// Real role middlewares; adminAuthenticate is stubbed to pick the role; the
// ownership predicate is mocked so denial paths return before any other query.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockServices = false;
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((x) => x);
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return fn;
});
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, res, next) => {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (token !== 'tech' && token !== 'admin') return res.status(401).json({ error: 'Admin authentication required' });
      req.technician = { id: `${token}-1`, role: token === 'tech' ? 'technician' : 'admin' };
      req.technicianId = req.technician.id;
      req.techRole = req.technician.role;
      return next();
    },
  };
});
jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: (req) => req.techRole === 'technician',
  technicianServicesCustomer: jest.fn(async (req) => (req.techRole !== 'technician' ? true : mockServices)),
  technicianCustomerIdsSubquery: jest.fn(() => 'SCOPED_CUSTOMER_IDS'),
  technicianCurrentVisitFilter: jest.fn((req, q) => q),
}));
jest.mock('../services/twilio', () => ({}));
const mockDraft = jest.fn(async () => ({ ok: true, text: 'Thanks, see you soon.' }));
jest.mock('../services/llm/call', () => ({ ...jest.requireActual('../services/llm/call'), dispatchWithFallback: (...a) => mockDraft(...a) }));
jest.mock('../utils/recruiting-thread-scope', () => ({ ...jest.requireActual('../utils/recruiting-thread-scope'), isRecruitingPhone: jest.fn(async () => false) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('@anthropic-ai/sdk', () => (function Anthropic() { return { messages: { create: jest.fn() } }; }));
const mockSendPrep = jest.fn(async () => ({ ok: true }));
jest.mock('../services/prep-guide-sender', () => ({ ...jest.requireActual('../services/prep-guide-sender'), sendPrepToCustomer: (...a) => mockSendPrep(...a) }));
const mockMarkRead = jest.fn(async () => ({ updated: 1, notificationsCleared: 0 }));
const mockMarkAllRead = jest.fn(async () => ({ updated: 3, notificationsCleared: 1 }));
jest.mock('../services/inbound-sms-read', () => ({
  markInboundSmsRead: (...a) => mockMarkRead(...a),
  markAllInboundSmsRead: (...a) => mockMarkAllRead(...a),
  countUnreadInboundSms: jest.fn(),
}));

const mockLoadPending = jest.fn();
jest.mock('../services/sms-pending-conversations', () => ({
  ...jest.requireActual('../services/sms-pending-conversations'),
  loadPendingSmsConversations: (...a) => mockLoadPending(...a),
}));

const express = require('express');
const db = require('../models/db');
const scope = require('../services/technician-visit-scope');
const router = require('../routes/admin-communications');

const CUSTOMER = '11111111-2222-4333-8444-555555555555';

function chain(firstResult = null) {
  const q = {};
  for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNot', 'orWhere', 'orWhereNotIn', 'leftJoin', 'join', 'joinRaw', 'select', 'orderBy', 'orderByRaw', 'limit', 'offset', 'modify', 'clone', 'clearSelect', 'clearOrder', 'whereRaw', 'groupBy', 'count']) q[m] = jest.fn(() => q);
  q.first = jest.fn(async () => firstResult);
  q.then = (resolve, reject) => Promise.resolve([]).then(resolve, reject);
  return q;
}

async function call(method, path, token, body) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/communications', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  mockServices = false;
  db.mockImplementation(() => { throw new Error('db must not be reached'); });
});

describe('the guard', () => {
  const resStub = () => { const r = { status: jest.fn(function (c) { this.code = c; return this; }), json: jest.fn(function (b) { this.body = b; return this; }) }; return r; };
  test('an admin passes without a lookup', async () => {
    const res = resStub();
    await expect(router._technicianCustomerGuard({ techRole: 'admin' }, res, null)).resolves.toBe(true);
    expect(scope.technicianServicesCustomer).not.toHaveBeenCalled();
  });
  test('a technician with no customer is refused (403), with a foreign customer 404, with their own passes', async () => {
    let res = resStub();
    await expect(router._technicianCustomerGuard({ techRole: 'technician' }, res, null)).resolves.toBe(false);
    expect(res.code).toBe(403);
    expect(res.body.code).toBe('TECHNICIAN_SCOPE');
    res = resStub();
    await expect(router._technicianCustomerGuard({ techRole: 'technician' }, res, CUSTOMER)).resolves.toBe(false);
    expect(res.code).toBe(404);
    mockServices = true;
    res = resStub();
    await expect(router._technicianCustomerGuard({ techRole: 'technician' }, res, CUSTOMER)).resolves.toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('routes', () => {
  test('GET /log?customerId= for a customer off the route → 404 before any query', async () => {
    const res = await call('GET', `/api/admin/communications/log?customerId=${CUSTOMER}`, 'tech');
    expect(res.status).toBe(404);
    expect(db).not.toHaveBeenCalled();
  });

  test('POST /send-prep for a customer off the route → 404 before the sender runs; on-route sends', async () => {
    expect((await call('POST', '/api/admin/communications/send-prep', 'tech', { customerId: CUSTOMER, pestType: 'flea', channel: 'sms' })).status).toBe(404);
    expect(mockSendPrep).not.toHaveBeenCalled();
    mockServices = true;
    expect((await call('POST', '/api/admin/communications/send-prep', 'tech', { customerId: CUSTOMER, pestType: 'flea', channel: 'sms' })).status).not.toBe(404);
    expect(mockSendPrep).toHaveBeenCalledTimes(1);
  });

  test('POST /messages/read on a message outside the route → 404 before the read runs', async () => {
    db.mockImplementation(() => chain({ id: 'm1' }));
    const res = await call('POST', '/api/admin/communications/messages/read', 'tech', { messageIds: ['m1'] });
    expect(res.status).toBe(404);
    expect(mockMarkRead).not.toHaveBeenCalled();
    expect(scope.technicianCustomerIdsSubquery).toHaveBeenCalled();
  });

  test('POST /messages/read on own-route messages reads; an admin skips the ownership query', async () => {
    db.mockImplementation(() => chain(null));
    expect((await call('POST', '/api/admin/communications/messages/read', 'tech', { messageIds: ['m1'] })).status).toBe(200);
    expect(mockMarkRead).toHaveBeenCalledTimes(1);
    db.mockImplementation(() => { throw new Error('db must not be reached'); });
    expect((await call('POST', '/api/admin/communications/messages/read', 'admin', { messageIds: ['m1'] })).status).toBe(200);
  });

  test('POST /messages/read-all needs a boundary and is office-only; a technician reads thread by thread', async () => {
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', {})).status).toBe(400);
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: 'nope' })).status).toBe(400);
    // A bare wall-clock time would be read in the server's zone: refused.
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: '2026-11-19T12:00:00' })).status).toBe(400);
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: 1763553600000 })).status).toBe(400);
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: new Date().toISOString(), contactPhone: 'front desk' })).status).toBe(400);
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: new Date().toISOString(), contactPhone: 4155550100 })).status).toBe(400);
    // A present but empty phone is refused, never widened to the whole inbox.
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: new Date().toISOString(), contactPhone: null })).status).toBe(400);
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: new Date().toISOString(), contactPhone: '' })).status).toBe(400);
    expect(mockMarkAllRead).not.toHaveBeenCalled();
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore: new Date().toISOString(), contactPhone: '+19415550100' })).status).toBe(200);
    expect(mockMarkAllRead).toHaveBeenLastCalledWith(expect.objectContaining({ contactPhone: '+19415550100' }));
    mockMarkAllRead.mockClear();
    expect(mockMarkAllRead).not.toHaveBeenCalled();
    const readBefore = '2026-11-19T12:00:00.000Z';
    // A technician is refused before any read: one thread at a time, through the scoped /messages/read check.
    const tech = await call('POST', '/api/admin/communications/messages/read-all', 'tech', { readBefore });
    expect(tech.status).toBe(403);
    expect(mockMarkAllRead).not.toHaveBeenCalled();
    expect((await call('POST', '/api/admin/communications/messages/read-all', 'admin', { readBefore })).status).toBe(200);
    expect(mockMarkAllRead).toHaveBeenLastCalledWith({
      readBefore: new Date(readBefore), role: 'admin', adminUserId: 'admin-1', contactPhone: null,
      // The inbox log's internal-phone exclusion rides along.
      excludePhones: expect.arrayContaining([expect.stringMatching(/^\+1\d{10}$/)]),
    });
  });

  describe('GET /unread-count', () => {
    const OWN = '99999999-2222-4333-8444-555555555555';
    const pendingRows = [
      { id: 'a', peer: '9415550101', customer_id: OWN },
      { id: 'b', peer: '9415550101', customer_id: OWN },
      { id: 'c', peer: '9415550102', customer_id: CUSTOMER },
      { id: 'd', peer: '9415550103', customer_id: null },
    ];
    // The lookup the badge makes over the pending rows: unread texts in threads the technician's inbox shows.
    let lookup;
    function visibleLookup(visibleIds) {
      db.mockImplementation((table) => {
        if (table !== 'messages as m') throw new Error(`unexpected table ${table}`);
        const q = { join: jest.fn(() => q), whereIn: jest.fn(() => q), andWhere: jest.fn(() => q) };
        q.pluck = jest.fn(async () => visibleIds);
        lookup = q;
        return q;
      });
    }
    beforeEach(() => {
      mockLoadPending.mockResolvedValue(pendingRows);
      scope.technicianCustomerIdsSubquery.mockImplementation(() => 'SCOPED_CUSTOMER_IDS');
      visibleLookup(['a', 'b']);
    });

    test('a technician counts only unread texts in threads its inbox shows (its own customers\' conversations)', async () => {
      const res = await call('GET', '/api/admin/communications/unread-count', 'tech');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ conversations: 1, messages: 2 });
      // Same ownership rule as /log: the conversation's customer, not a phone match.
      expect(lookup.join).toHaveBeenCalledWith('conversations as c', 'c.id', 'm.conversation_id');
      expect(lookup.whereIn).toHaveBeenCalledWith('m.id', ['a', 'b', 'c', 'd']);
      expect(lookup.whereIn).toHaveBeenCalledWith('c.customer_id', 'SCOPED_CUSTOMER_IDS');
      expect(lookup.andWhere).toHaveBeenCalledTimes(1);
    });

    test('a technician count drops a text somebody already read (owner 2026-11-19)', async () => {
      visibleLookup(['b']);
      const res = await call('GET', '/api/admin/communications/unread-count', 'tech');
      expect(res.body).toEqual({ conversations: 1, messages: 1 });
    });

    test('no pending texts: a zero count and no lookup', async () => {
      mockLoadPending.mockResolvedValue([]);
      const res = await call('GET', '/api/admin/communications/unread-count', 'tech');
      expect(res.body).toEqual({ conversations: 0, messages: 0 });
      expect(db).not.toHaveBeenCalledWith('messages as m');
    });

    test('a technician asking for a customer off its route gets 404 and no count', async () => {
      const res = await call('GET', `/api/admin/communications/unread-count?customerId=${CUSTOMER}`, 'tech');
      expect(res.status).toBe(404);
      expect(mockLoadPending).not.toHaveBeenCalled();
    });

    test('an admin still gets the shared unread count from the unscoped reader', async () => {
      const read = require('../services/inbound-sms-read');
      const counts = { conversations: 7, messages: 9, needsReplyConversations: 10 };
      read.countUnreadInboundSms.mockResolvedValue(counts);
      const res = await call('GET', '/api/admin/communications/unread-count', 'admin');
      expect(res.body).toEqual(counts);
      expect(read.countUnreadInboundSms).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin', unreadOnly: true }));
      expect(mockLoadPending).not.toHaveBeenCalled();
    });
  });

  test('GET /agent-draft for a technician requires an on-route customer', async () => {
    expect((await call('GET', `/api/admin/communications/agent-draft?phone=9415550100`, 'tech')).status).toBe(403);
    expect((await call('GET', `/api/admin/communications/agent-draft?customerId=${CUSTOMER}`, 'tech')).status).toBe(404);
  });
});

describe('AI draft reads own-customer texts only (B13)', () => {
  const PHONE = '9415550100';
  // GET /unread-count above swaps in a rows-returning scope query, and a
  // mock implementation outlives its describe: reset it to the module mock's
  // marker so this block does not depend on test order.
  beforeEach(() => { scope.technicianCustomerIdsSubquery.mockImplementation(() => 'SCOPED_CUSTOMER_IDS'); });
  function draftTables(sharing, spy) {
    db.mockImplementation((table) => {
      const q = chain(null);
      if (table === 'customers') {
        q.whereRaw = jest.fn((sql, bindings) => { spy.slotSql = sql; spy.bindings = bindings; return q; });
        q.then = (resolve, reject) => Promise.resolve(sharing).then(resolve, reject);
      }
      if (table === 'sms_log') {
        q.whereIn = jest.fn((...args) => { spy.historyWhereIn = args; return q; });
      }
      return q;
    });
  }

  test('a technician is refused when an off-route customer holds the number in a secondary slot, and every phone slot was checked', async () => {
    const spy = {};
    draftTables([{ id: 'c-own' }, { id: 'c-other' }], spy);
    scope.technicianServicesCustomer.mockImplementation(async (_req, id) => id === 'c-own');
    const res = await call('POST', '/api/admin/communications/ai-draft', 'tech', { customerPhone: PHONE });
    expect(res.status).toBe(404);
    for (const col of ['phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone', 'secondary_phone']) {
      expect(spy.slotSql).toContain(`COALESCE(${col}, '')`);
    }
    expect(spy.bindings).toEqual(Array(5).fill(PHONE));
    expect(mockDraft).not.toHaveBeenCalled();
  });

  test('a technician with only own customers on the number drafts from texts of its own customers only', async () => {
    const spy = {};
    draftTables([{ id: 'c-own' }], spy);
    scope.technicianServicesCustomer.mockImplementation(async () => true);
    const res = await call('POST', '/api/admin/communications/ai-draft', 'tech', { customerPhone: PHONE });
    expect(res.status).toBe(200);
    expect(spy.historyWhereIn).toEqual(['sms_log.customer_id', 'SCOPED_CUSTOMER_IDS']);
  });

  test('an admin draft reads the number unscoped, as before', async () => {
    const spy = {};
    draftTables([], spy);
    const res = await call('POST', '/api/admin/communications/ai-draft', 'admin', { customerPhone: PHONE });
    expect(res.status).toBe(200);
    expect(spy.historyWhereIn).toBeUndefined();
    expect(spy.slotSql).toBeUndefined();
  });
});

describe('a technician texts from an office line or its own line only (B16)', () => {
  const allowed = router._technicianAllowedFromNumber;
  const OFFICE = '+19412972817';
  const MAIN = '+19412975749';
  const OWN_LINE = '+19413529161';
  const tech = { techRole: 'technician', technician: { id: 'tech-1', twilio_number: OWN_LINE } };

  test('office lines and the technician\'s own tech line are kept', () => {
    expect(allowed(tech, OFFICE)).toBe(OFFICE);
    expect(allowed(tech, MAIN)).toBe(MAIN);
    expect(allowed(tech, OWN_LINE)).toBe(OWN_LINE);
  });

  test('another technician\'s line, the recruiting line and a tracking line are ignored', () => {
    const other = { techRole: 'technician', technician: { id: 'tech-1', twilio_number: '+19413529999' } };
    expect(allowed(other, OWN_LINE)).toBeUndefined();
    expect(allowed(tech, '+18559260203')).toBeUndefined();
    expect(allowed(tech, '+19412412459')).toBeUndefined();
  });

  test('a technician with no line of its own cannot pick a tech line; no fromNumber stays empty', () => {
    const noLine = { techRole: 'technician', technician: { id: 'tech-1', twilio_number: null } };
    expect(allowed(noLine, OWN_LINE)).toBeUndefined();
    expect(allowed(tech, undefined)).toBeUndefined();
  });

  test('an admin keeps any line it asks for', () => {
    expect(allowed({ techRole: 'admin', technician: { id: 'admin-1' } }, OWN_LINE)).toBe(OWN_LINE);
  });

  test('the send route refuses a line outside this rule, and never swaps it for another in silence', async () => {
    const picked = router._pickedSender;
    const held = jest.spyOn(require('../services/tech-line'), 'lineForTechnician').mockResolvedValue({ number: OWN_LINE });
    expect(await picked(tech, OWN_LINE)).toEqual({ fromNumber: OWN_LINE });
    expect(await picked(tech, '+19412412459')).toEqual({ refusal: expect.objectContaining({ code: 'SENDER_NOT_ALLOWED' }) });
    held.mockResolvedValue(null); // the switch went off, or the technician no longer works in the field
    expect(await picked(tech, OWN_LINE)).toEqual({ refusal: expect.objectContaining({ code: 'SENDER_NOT_ALLOWED' }) });
    held.mockRestore();
    expect((await picked(tech, '+15555550100')).refusal.error).toMatch(/must be a Waves/);
    expect(await picked(tech, undefined)).toEqual({ fromNumber: undefined });
    const src = require('node:fs').readFileSync(require.resolve('../routes/admin-communications'), 'utf8');
    expect(src).toMatch(/const \{ fromNumber, refusal \} = await pickedSender\(req, requestedFromNumber\);\s+if \(refusal\) return res\.status\(400\)\.json\(refusal\);/);
  });
});
