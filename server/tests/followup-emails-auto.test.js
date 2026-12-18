'use strict';

let mockTxImpl = null;
const mockDb = jest.fn(() => { throw new Error('unexpected direct db call'); });
mockDb.transaction = jest.fn((fn, ...rest) => {
  if (mockTxImpl) return mockTxImpl(fn, ...rest);
  return fn(mockDb);
});

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn((_name, fn) => fn()),
}));

const { followupEmailsAutoLive } = require('../config/feature-gates');
const {
  MAX_WEEKLY_AUTO_SECOND_LOOK,
  CROSS_QUEUE_COOLDOWN_DAYS,
  AUTO_SECOND_LOOK_ACTOR,
  AUTO_WINBACK_ACTOR,
  isAutoFollowupWeekday,
  countWeeklySecondLookUsed,
  hasRecentCrossQueueMarketingEmail,
  runWeeklyAutoFollowupEmails,
  runAutoFollowupEmailsTick,
} = require('../services/followup-emails-auto');

function makeQueryChain(result) {
  const chain = {
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn(() => chain),
    orWhere: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereNot: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    count: jest.fn(() => chain),
    select: jest.fn(async () => (Array.isArray(result) ? result : [])),
    first: jest.fn(async () => result),
    then: (resolve, reject) => Promise.resolve(Array.isArray(result) ? result : []).then(resolve, reject),
  };
  return chain;
}

describe('GATE_FOLLOWUP_EMAILS_AUTO & autonomous weekly follow-up runner', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
    mockTxImpl = null;
    jest.clearAllMocks();
  });

  test('followupEmailsAutoLive is strict === "true" and dark by default', () => {
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;
    expect(followupEmailsAutoLive()).toBe(false);
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = '1';
    expect(followupEmailsAutoLive()).toBe(false);
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'shadow';
    expect(followupEmailsAutoLive()).toBe(false);
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    expect(followupEmailsAutoLive()).toBe(true);
  });

  test('when GATE_FOLLOWUP_EMAILS_AUTO is off, runWeeklyAutoFollowupEmails exits with zero DB queries or sends', async () => {
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;
    const conn = jest.fn(() => { throw new Error('DB must not be touched when gate is off'); });
    const secondLook = { listSecondLookCandidates: jest.fn(), approveAndSendSecondLook: jest.fn() };
    const winback = { getFollowUpQueue: jest.fn(), approveAndSendWinback: jest.fn(), MAX_WINBACK_BATCH: 20 };

    const res = await runWeeklyAutoFollowupEmails({ conn, deps: { secondLook, winback } });
    expect(res).toEqual({ ok: true, skipped: 'gate_off', secondLook: null, winback: null });
    expect(conn).not.toHaveBeenCalled();
    expect(secondLook.listSecondLookCandidates).not.toHaveBeenCalled();
    expect(winback.getFollowUpQueue).not.toHaveBeenCalled();
  });

  test('passes onlyCurrentPrice, weeklyCap=20, crossQueueCooldownDays=14, and requireAutoGate to both queues', async () => {
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';

    const conn = jest.fn((table) => {
      if (table === 'estimate_second_look_sends') return makeQueryChain({ cnt: '3' });
      throw new Error(`unexpected table ${table}`);
    });
    const secondLook = {
      listSecondLookCandidates: jest.fn(async () => ({
        candidates: [{ estimateId: '11111111-1111-4111-8111-111111111111' }],
      })),
      approveAndSendSecondLook: jest.fn(async () => ({ batchKey: 'b1', sent: 1, skipped: 0, failed: 0 })),
    };
    const winback = {
      MAX_WINBACK_BATCH: 20,
      getFollowUpQueue: jest.fn(async () => ({
        counts: { winbackWeeklyRemaining: 20 },
        winback: [{ leadId: '22222222-2222-4222-8222-222222222222' }],
      })),
      approveAndSendWinback: jest.fn(async () => ({ sent: 1, skipped: 0, failed: 0 })),
    };

    const now = new Date('2026-12-18T15:31:00Z');
    const res = await runWeeklyAutoFollowupEmails({ now, conn, deps: { secondLook, winback } });

    expect(res.ok).toBe(true);
    expect(res.secondLook.sent).toBe(1);
    expect(res.winback.sent).toBe(1);

    expect(secondLook.listSecondLookCandidates).toHaveBeenCalledWith({
      limit: MAX_WEEKLY_AUTO_SECOND_LOOK - 3,
      now,
      onlyCurrentPrice: true,
      crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
    });
    expect(secondLook.approveAndSendSecondLook).toHaveBeenCalledWith({
      estimateIds: ['11111111-1111-4111-8111-111111111111'],
      performedBy: AUTO_SECOND_LOOK_ACTOR,
      now,
      requireCurrentPrice: true,
      weeklyCap: MAX_WEEKLY_AUTO_SECOND_LOOK,
      crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
      requireAutoGate: true,
    });
    expect(winback.getFollowUpQueue).toHaveBeenCalledWith({
      now,
      winbackLimit: 20,
      conn,
      crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
    });
    expect(winback.approveAndSendWinback).toHaveBeenCalledWith({
      leadIds: ['22222222-2222-4222-8222-222222222222'],
      actor: AUTO_WINBACK_ACTOR,
      now,
      conn,
      crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
      requireAutoGate: true,
    });
  });

  test('Second-Look auto-send stops when rolling 7-day cap of 20 is already reached', async () => {
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
    delete process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK;

    const conn = jest.fn(() => makeQueryChain({ cnt: '20' }));
    const secondLook = { listSecondLookCandidates: jest.fn(), approveAndSendSecondLook: jest.fn() };
    const winback = { MAX_WINBACK_BATCH: 20, getFollowUpQueue: jest.fn(), approveAndSendWinback: jest.fn() };

    const res = await runWeeklyAutoFollowupEmails({ conn, deps: { secondLook, winback } });
    expect(res.secondLook.skipped).toBe('weekly_cap_reached');
    expect(secondLook.listSecondLookCandidates).not.toHaveBeenCalled();
    expect(secondLook.approveAndSendSecondLook).not.toHaveBeenCalled();
    expect(res.winback.skipped).toBe('queue_gate_off');
  });

  test('mid-run gate kill stops Win-Back if GATE_FOLLOWUP_EMAILS_AUTO is unset during Second-Look', async () => {
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';

    const conn = jest.fn(() => makeQueryChain({ cnt: '0' }));
    const secondLook = {
      listSecondLookCandidates: jest.fn(async () => ({
        candidates: [{ estimateId: '11111111-1111-4111-8111-111111111111' }],
      })),
      approveAndSendSecondLook: jest.fn(async () => {
        delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;
        return { sent: 1, skipped: 0, failed: 0 };
      }),
    };
    const winback = { MAX_WINBACK_BATCH: 20, getFollowUpQueue: jest.fn(), approveAndSendWinback: jest.fn() };

    const res = await runWeeklyAutoFollowupEmails({ conn, deps: { secondLook, winback } });
    expect(res.winback.skipped).toBe('gate_off');
    expect(winback.getFollowUpQueue).not.toHaveBeenCalled();
  });

  test('hasRecentCrossQueueMarketingEmail detects sibling queue claims and nurture.plan_offer emails without self-blocking', async () => {
    const winbackHitConn = jest.fn((table) => {
      if (table === 'lead_followup_winback_sends') return makeQueryChain({ id: 'wb-1' });
      return makeQueryChain(null);
    });
    const blockedBySibling = await hasRecentCrossQueueMarketingEmail(winbackHitConn, 'Alex@Example.com', new Date('2026-12-18T15:00:00Z'), {
      ownTemplates: ['estimate.second_look'],
      otherSendTable: 'lead_followup_winback_sends',
      cooldownDays: 14,
    });
    expect(blockedBySibling).toBe(true);

    let queriedTemplates = null;
    const msgHitConn = jest.fn((table) => {
      if (table === 'estimate_second_look_sends') return makeQueryChain(null);
      if (table === 'email_messages') {
        const c = makeQueryChain({ id: 'em-1' });
        c.whereIn = jest.fn((col, vals) => {
          if (col === 'template_key') queriedTemplates = vals;
          return c;
        });
        return c;
      }
      throw new Error(`unexpected table ${table}`);
    });
    const blockedByPlanOffer = await hasRecentCrossQueueMarketingEmail(msgHitConn, 'Alex@Example.com', new Date('2026-12-18T15:00:00Z'), {
      ownTemplates: ['lead.followup_winback'],
      otherSendTable: 'estimate_second_look_sends',
      cooldownDays: 14,
    });
    expect(blockedByPlanOffer).toBe(true);
    expect(queriedTemplates).toEqual(['estimate.second_look', 'nurture.plan_offer', 'nurture.plan_offer_reminder']);
    expect(queriedTemplates).not.toContain('lead.followup_winback');
  });

  test('hasRecentCrossQueueMarketingEmail fails closed (propagates DB error) instead of returning false', async () => {
    const failingConn = jest.fn(() => {
      const c = makeQueryChain(null);
      c.first = jest.fn(async () => { throw new Error('db connection lost'); });
      return c;
    });
    await expect(hasRecentCrossQueueMarketingEmail(failingConn, 'alex@example.com', new Date(), {
      ownTemplates: ['estimate.second_look'],
      otherSendTable: 'lead_followup_winback_sends',
      cooldownDays: 14,
    })).rejects.toThrow('db connection lost');
  });

  test('countWeeklySecondLookUsed counts claimed and sent rows in the 7-day rolling window', async () => {
    const conn = jest.fn(() => makeQueryChain({ cnt: '7' }));
    expect(await countWeeklySecondLookUsed(conn, new Date('2026-12-18T15:00:00Z'))).toBe(7);
  });

  test('runAutoFollowupEmailsTick gates before acquiring lock and runs only on Tue/Fri ET', async () => {
    const runExclusiveFn = jest.fn((_name, fn) => fn());
    const runWeeklyFn = jest.fn(async () => ({ ok: true, secondLook: { sent: 2 }, winback: { sent: 1 } }));

    // 1. Gate off on Friday -> exits before runExclusive
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;
    const fri = new Date('2026-12-18T15:31:00Z'); // Fri 10:31 AM ET
    expect(isAutoFollowupWeekday(fri)).toBe(true);
    expect(await runAutoFollowupEmailsTick({ now: fri, runExclusiveFn, runWeeklyFn })).toEqual({ ok: true, skipped: 'gate_off' });
    expect(runExclusiveFn).not.toHaveBeenCalled();

    // 2. Gate on, Wednesday -> skips before runExclusive
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    const wed = new Date('2026-12-23T15:31:00Z'); // Wed 10:31 AM ET
    expect(isAutoFollowupWeekday(wed)).toBe(false);
    expect(await runAutoFollowupEmailsTick({ now: wed, runExclusiveFn, runWeeklyFn })).toEqual({ ok: true, skipped: 'not_scheduled_day' });
    expect(runExclusiveFn).not.toHaveBeenCalled();

    // 3. Gate on, Tuesday -> runs under followup-emails-auto-weekly lock
    const tue = new Date('2026-12-22T15:31:00Z'); // Tue 10:31 AM ET
    expect(isAutoFollowupWeekday(tue)).toBe(true);
    const out = await runAutoFollowupEmailsTick({ now: tue, runExclusiveFn, runWeeklyFn });
    expect(runExclusiveFn).toHaveBeenCalledWith('followup-emails-auto-weekly', expect.any(Function));
    expect(runWeeklyFn).toHaveBeenCalledWith({ now: tue });
    expect(out.ok).toBe(true);
  });

  test('estimate-second-look requireAutoGate and requireCurrentPrice guard provider boundary', async () => {
    const secondLook = require('../services/estimate-second-look');
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;

    const gateOffRes = await secondLook.approveAndSendSecondLook({
      estimateIds: ['11111111-1111-4111-8111-111111111111'],
      requireAutoGate: true,
    });
    expect(gateOffRes.ok).toBe(false);
    expect(gateOffRes.gateOff).toBe(true);
    expect(gateOffRes.statusCode).toBe(409);

    const boundaryOff = await secondLook._private.secondLookMayStillSend(
      '11111111-1111-4111-8111-111111111111',
      'alex@example.com',
      { lookbackCutoff: new Date('2026-06-01T00:00:00Z'), requireAutoGate: true },
    );
    expect(boundaryOff).toEqual({ ok: false, reason: 'auto_followup_gate_disabled' });

    // Stale >60d quote blocked at provider boundary when requireCurrentPrice is true.
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    const now = new Date('2026-12-18T15:00:00Z');
    mockTxImpl = async (fn) => fn((table) => {
      if (table === 'estimates') {
        return makeQueryChain({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'sent',
          token: 'tok-123',
          sent_at: '2026-09-01T15:00:00Z', // >60d old -> review_price
          expires_at: '2027-01-15T00:00:00Z',
          customer_email: 'alex@example.com',
          service_interest: 'Quarterly Pest Control',
          pricing_version: 'v4.2',
          estimate_data: { services: ['pest'] },
        });
      }
      return makeQueryChain(null);
    });
    const staleVerdict = await secondLook._private.secondLookMayStillSend(
      '11111111-1111-4111-8111-111111111111',
      'alex@example.com',
      {
        lookbackCutoff: new Date('2026-06-01T00:00:00Z'),
        pinnedNowMs: now.getTime(),
        requireCurrentPrice: true,
        requireAutoGate: true,
      },
    );
    expect(staleVerdict).toEqual({ ok: false, reason: 'price_review_required' });
  });

  test('lead-followup-queue requireAutoGate blocks autonomous Win-Back when GATE_FOLLOWUP_EMAILS_AUTO is off', async () => {
    const queue = require('../services/lead-followup-queue');
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;

    await expect(queue.approveAndSendWinback({
      leadIds: ['22222222-2222-4222-8222-222222222222'],
      requireAutoGate: true,
    })).rejects.toMatchObject({ status: 409, code: 'AUTO_FOLLOWUP_GATE_DISABLED' });
  });
});
