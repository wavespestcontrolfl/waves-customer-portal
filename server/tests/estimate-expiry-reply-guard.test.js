'use strict';

// Guard tests for pausing quote auto-expiry when the customer already replied
// by inbound SMS or strict-authenticated inbound email (owner ruling 2026-12-07).
// Includes Codex pre-push guards:
//   - Received estimate deposits are NEVER paused (reach refund sweep on expiry).
//   - Explicit expiry hold is capped to REPLY_GRACE_DAYS past expires_at.
//   - Unrelated third-party senders guessing a slug cannot suppress expiry; only
//     known customer/contact emails, customer_id-linked rows, customer-CC'd rows,
//     or verified thread participants qualify.
//   - Email candidate scan paginates beyond 50 rejected rows.
//   - Expiry commits lock & recheck each candidate inside its own transaction.

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/inbox-hygiene', () => ({
  hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
}));

const logger = require('../services/logger');
const { shouldPauseEstimateExpiry, subjectMentionsSlug, replyExtensionDeadline } = require('../services/estimate-expiry-reply-guard');

function makeGuardConn({
  depositRow = null,
  smsRow = null,
  customerRow = null,
  emailPages = [],
  threadOutboundRows = [],
  throwOnSms = false,
} = {}) {
  let emailPageIdx = 0;
  return jest.fn((table) => {
    const q = {};
    const chain = () => q;
    let isThreadOutbound = false;
    ['join', 'where', 'andWhere', 'orWhere', 'whereNull', 'orderBy', 'limit'].forEach((m) => {
      q[m] = jest.fn(chain);
    });
    q.whereRaw = jest.fn((sql) => {
      if (String(sql).includes('COALESCE((') && !String(sql).startsWith('NOT')) isThreadOutbound = true;
      return q;
    });
    if (table === 'estimate_deposits') {
      q.first = jest.fn(() => Promise.resolve(depositRow));
    } else if (table === 'messages') {
      q.first = jest.fn(() => (throwOnSms ? Promise.reject(Object.assign(new Error('db timeout'), { code: '57014' })) : Promise.resolve(smsRow)));
    } else if (table === 'customers') {
      q.first = jest.fn(() => Promise.resolve(customerRow));
    } else if (table === 'emails') {
      q.select = jest.fn(() => {
        if (isThreadOutbound) return Promise.resolve(threadOutboundRows);
        const page = emailPages[emailPageIdx] || [];
        emailPageIdx += 1;
        return Promise.resolve(page);
      });
    }
    return q;
  });
}

describe('subjectMentionsSlug', () => {
  test('matches exact estimate slug with word boundaries and rejects superstrings', () => {
    expect(subjectMentionsSlug('Re: Estimate EST-2026-9999', 'EST-2026-9999')).toBe(true);
    expect(subjectMentionsSlug('Question about est-2026-9999?', 'EST-2026-9999')).toBe(true);
    expect(subjectMentionsSlug('Estimate EST-2026-99990', 'EST-2026-9999')).toBe(false);
    expect(subjectMentionsSlug('General question', 'EST-2026-9999')).toBe(false);
  });
});

describe('shouldPauseEstimateExpiry', () => {
  beforeEach(() => jest.clearAllMocks());

  const now = new Date('2026-12-08T11:00:00Z');
  const baseEst = {
    id: 'est-1',
    status: 'viewed',
    customer_id: 'cust-1',
    customer_email: 'customer@example.test',
    customer_phone: '(941) 555-0144',
    estimate_slug: 'EST-2026-9999',
    sent_at: '2026-12-01T15:00:00Z',
    expires_at: '2026-12-08T05:00:00Z',
    created_at: '2026-12-01T14:00:00Z',
    estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T15:00:00Z' } },
  };

  test('pauses expiry when an inbound SMS reply exists after delivery', async () => {
    const conn = makeGuardConn({ smsRow: { id: 'msg-1' } });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { explicitExpiry: true, now })).toBe(true);
  });

  test('never pauses fixed-validity bids, self-serve plan quotes, plan offers, or estimates with received deposits', async () => {
    const conn = makeGuardConn({ smsRow: { id: 'msg-1' } });
    expect(await shouldPauseEstimateExpiry(conn, { ...baseEst, source: 'plan_restart' }, { explicitExpiry: true, now })).toBe(false);
    expect(await shouldPauseEstimateExpiry(conn, { ...baseEst, source: 'plan_start' }, { explicitExpiry: true, now })).toBe(false);
    expect(await shouldPauseEstimateExpiry(conn, { ...baseEst, estimate_data: { proposal: { validThrough: '2026-12-08' } } }, { explicitExpiry: true, now })).toBe(false);
    expect(await shouldPauseEstimateExpiry(conn, { ...baseEst, estimate_data: { planStart: { offer: { jobId: 'j1', endsAt: '2026-12-08', firstVisitFrom: '2026-12-09' } } } }, { explicitExpiry: true, now })).toBe(false);

    const depConn = makeGuardConn({ depositRow: { id: 'dep-1' }, smsRow: { id: 'msg-1' } });
    expect(await shouldPauseEstimateExpiry(depConn, baseEst, { explicitExpiry: true, now })).toBe(false);
    expect(await shouldPauseEstimateExpiry(depConn, baseEst, { explicitExpiry: false, now })).toBe(false);
  });

  test('measures 7-day reply extension from original expires_at through 23:59:59 ET', () => {
    expect(replyExtensionDeadline({ expires_at: '2026-12-08T05:00:00Z' }).toISOString()).toBe('2026-12-16T04:59:59.000Z');
  });

  test('stops holding explicit expiry once already extended once or past the 7-day grace window', async () => {
    const lateNow = new Date('2026-12-20T11:00:00Z');
    const conn = makeGuardConn({ smsRow: { id: 'msg-1' } });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { explicitExpiry: true, now: lateNow })).toBe(false);
    const alreadyExtended = {
      ...baseEst,
      estimate_data: { ...baseEst.estimate_data, replyExpiryHoldAt: '2026-12-08T11:00:00Z' },
    };
    expect(await shouldPauseEstimateExpiry(conn, alreadyExtended, { explicitExpiry: true, now })).toBe(false);
  });

  test('pauses expiry when strict-authenticated email arrives from customer address', async () => {
    const conn = makeGuardConn({
      emailPages: [[{
        id: 'em-1',
        received_at: '2026-12-05T14:00:00Z',
        from_address: 'customer@example.test',
        subject: 'Quick question',
        authentication_results: 'dkim=pass header.d=example.test',
      }]],
    });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { now })).toBe(true);
  });

  test('pauses when spouse replies on verified outbound customer thread or CCs customer, but rejects display-name customer_id or unrelated slug guessers', async () => {
    const unrelatedConn = makeGuardConn({
      emailPages: [[{
        id: 'em-stranger',
        customer_id: 'cust-1', // display-name guess must NOT be trusted!
        received_at: '2026-12-05T14:00:00Z',
        from_address: 'stranger@otherdomain.test',
        to_address: 'contact@wavespestcontrol.com',
        cc_address: null,
        gmail_thread_id: 'thr-unrelated',
        subject: 'Re: Estimate EST-2026-9999',
        authentication_results: 'dkim=pass header.d=otherdomain.test',
      }]],
      threadOutboundRows: [],
    });
    expect(await shouldPauseEstimateExpiry(unrelatedConn, baseEst, { now })).toBe(false);

    const spouseThreadConn = makeGuardConn({
      emailPages: [[{
        id: 'em-spouse',
        received_at: '2026-12-05T14:00:00Z',
        from_address: 'spouse@otherdomain.test',
        to_address: 'contact@wavespestcontrol.com',
        cc_address: null,
        gmail_thread_id: 'thr-estimate',
        subject: 'Re: Estimate EST-2026-9999',
        authentication_results: 'dkim=pass header.d=otherdomain.test',
      }]],
      threadOutboundRows: [{ to_address: 'Customer <customer@example.test>', cc_address: null }],
    });
    expect(await shouldPauseEstimateExpiry(spouseThreadConn, baseEst, { now })).toBe(true);

    const bareCcConn = makeGuardConn({
      emailPages: [[{
        id: 'em-bare-cc',
        received_at: '2026-12-05T14:00:00Z',
        from_address: 'stranger@otherdomain.test',
        to_address: 'contact@wavespestcontrol.com',
        cc_address: 'customer@example.test',
        gmail_thread_id: 'thr-new',
        subject: 'Estimate EST-2026-9999',
        authentication_results: 'dkim=pass header.d=otherdomain.test',
      }]],
      threadOutboundRows: [],
    });
    expect(await shouldPauseEstimateExpiry(bareCcConn, baseEst, { now })).toBe(false);
  });

  test('paginates past 50 rejected email rows to find an older qualifying reply', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: `rej-${i}`,
      received_at: `2026-12-07T10:${String(i).padStart(2, '0')}:00Z`,
      from_address: 'customer@example.test',
      subject: 'Spoofed',
      authentication_results: 'dkim=fail',
    }));
    const page2 = [{
      id: 'valid-older',
      received_at: '2026-12-02T12:00:00Z',
      from_address: 'customer@example.test',
      subject: 'Valid older reply',
      authentication_results: 'dkim=pass header.d=example.test',
    }];
    const conn = makeGuardConn({ emailPages: [page1, page2] });
    expect(await shouldPauseEstimateExpiry(conn, baseEst, { now })).toBe(true);
  });

  test('never pauses draft estimates and logs only error code on lookup failure', async () => {
    const draftConn = makeGuardConn({ smsRow: { id: 'msg-1' } });
    expect(await shouldPauseEstimateExpiry(draftConn, { ...baseEst, status: 'draft' }, { now })).toBe(false);

    const errConn = makeGuardConn({ throwOnSms: true });
    expect(await shouldPauseEstimateExpiry(errConn, baseEst, { explicitExpiry: false, now })).toBe(true);
    expect(await shouldPauseEstimateExpiry(errConn, baseEst, { explicitExpiry: true, now })).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('(57014)'));
    expect(logger.warn.mock.calls[0][0]).not.toContain('example.test');
    expect(logger.warn.mock.calls[0][0]).not.toContain('941');
  });

  test('bounds age-only (null expires_at) reply hold to 1x +7d and preserves international country codes in SMS matching', async () => {
    const now = new Date('2026-12-07T15:00:00Z');
    const ageOnlyEst = {
      ...baseEst,
      expires_at: null,
      estimate_data: {},
    };
    const smsConn = makeGuardConn({ smsRow: { id: 'msg-age' } });
    expect(await shouldPauseEstimateExpiry(smsConn, ageOnlyEst, { explicitExpiry: false, now })).toBe(true);
    const heldOnce = {
      ...ageOnlyEst,
      estimate_data: { replyExpiryHoldAt: '2026-11-29T15:00:00Z' },
    };
    expect(await shouldPauseEstimateExpiry(smsConn, heldOnce, { explicitExpiry: false, now })).toBe(false);

    // Inspect raw SQL phone predicate for NANP vs international numbers (no RIGHT(..., 10) cross-country collision).
    const rawClauses = [];
    const spyConn = jest.fn((table) => {
      const q = {};
      ['join', 'where', 'whereNull', 'whereNotNull', 'whereNot', 'whereIn', 'orWhere', 'whereRaw', 'orderBy', 'limit'].forEach((m) => {
        q[m] = jest.fn((...args) => {
          for (const a of args) if (typeof a === 'function') a.call(q, q);
          return q;
        });
      });
      q.andWhere = jest.fn((fn) => { if (typeof fn === 'function') fn.call(q, q); return q; });
      q.orWhereRaw = jest.fn((sql, bindings) => { rawClauses.push({ table, sql, bindings }); return q; });
      q.first = jest.fn(async () => (table === 'messages' ? { id: 'msg-1' } : null));
      q.select = jest.fn(async () => []);
      return q;
    });
    await shouldPauseEstimateExpiry(spyConn, { ...ageOnlyEst, customer_phone: '+442079460958', customer_id: null }, { now });
    const intlClause = rawClauses.find((c) => c.table === 'messages');
    expect(intlClause.sql).not.toMatch(/RIGHT\(/i);
    expect(intlClause.bindings).toEqual(['442079460958']);

    rawClauses.length = 0;
    await shouldPauseEstimateExpiry(spyConn, { ...ageOnlyEst, customer_phone: '(941) 555-0199', customer_id: null }, { now });
    const nanpClause = rawClauses.find((c) => c.table === 'messages');
    expect(nanpClause.sql).toContain("NOT LIKE '+%' OR conversations.contact_phone LIKE '+1%'");
    expect(nanpClause.bindings).toEqual(['9415550199', '19415550199']);
  });
});

describe('runEstimateExpiration locks and rechecks each candidate inside a transaction', () => {
  test('skips replied candidate and expires only unreplied locked candidate', async () => {
    jest.resetModules();
    const updatedIds = [];
    const lockedIds = [];
    const byId = {
      'est-replied': { id: 'est-replied', status: 'viewed', customer_name: 'Replied Lead' },
      'est-silent': { id: 'est-silent', status: 'sent', customer_name: 'Silent Lead', disposition: 'expired_unviewed' },
    };
    let selectCount = 0;
    const mockDb = jest.fn(() => {
      let targetId = null;
      let sawForUpdate = false;
      const q = {};
      const chain = () => q;
      ['whereRaw', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull', 'orWhere', 'orWhereRaw', 'modify'].forEach((m) => {
        q[m] = jest.fn(chain);
      });
      q.where = jest.fn((col, val) => {
        if (col === 'id') targetId = val;
        else if (col && typeof col === 'object' && col.id) targetId = col.id;
        return q;
      });
      q.forUpdate = jest.fn(() => {
        sawForUpdate = true;
        return q;
      });
      q.select = jest.fn(() => {
        selectCount += 1;
        return Promise.resolve(selectCount === 1 ? [{ id: 'est-replied' }, { id: 'est-silent' }] : []);
      });
      q.first = jest.fn(() => {
        if (sawForUpdate && targetId) lockedIds.push(targetId);
        return Promise.resolve(byId[targetId] || null);
      });
      q.update = jest.fn(() => {
        updatedIds.push(targetId);
        return Promise.resolve([byId[targetId]]);
      });
      return q;
    });
    mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
    mockDb.transaction = jest.fn(async (run) => run(mockDb));

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    jest.doMock('../services/estimate-conversion-guard', () => ({ excludePendingFirstBookings: (q) => q }));
    jest.doMock('../services/estimate-deposits', () => ({ sweepTerminalEstimateDeposits: jest.fn(async () => undefined) }));
    jest.doMock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => undefined) }));
    jest.doMock('../services/estimate-expiry-reply-guard', () => ({
      evaluateReplyExpiryPause: jest.fn(async (_trx, est) => ({
        pause: est.id === 'est-replied',
        replied: est.id === 'est-replied',
      })),
      shouldPauseEstimateExpiry: jest.fn(async (_trx, est) => est.id === 'est-replied'),
      replyExtensionDeadline: jest.fn((_est, now) => new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)),
    }));

    const { runEstimateExpiration } = require('../services/estimate-expiration');
    const out = await runEstimateExpiration();
    expect(out).toEqual({ aged: 1, dateExpired: 0 });
    expect(lockedIds).toEqual(['est-replied', 'est-silent']);
    expect(updatedIds).toEqual(['est-replied', 'est-silent']);
  });
});
