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
  isClosedCompanyHoliday,
  countWeeklySecondLookUsed,
  hasRecentCrossQueueMarketingEmail,
  planOfferCrossQueueGuard,
  autoWinbackLeadQuietBlock,
  verifySecondLookCurrentPricing,
  sameEstimatePricingSnapshot,
  runWeeklyAutoFollowupEmails,
  runAutoFollowupEmailsTick,
} = require('../services/followup-emails-auto');

function makeQueryChain(result) {
  const chain = {
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn((arg) => {
      if (typeof arg === 'function') arg(chain);
      return chain;
    }),
    orWhere: jest.fn((arg) => {
      if (typeof arg === 'function') arg(chain);
      return chain;
    }),
    whereIn: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    orWhereRaw: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    orWhereNotNull: jest.fn(() => chain),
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
      requireQuietLead: true,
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

    const res = await runWeeklyAutoFollowupEmails({
      now: new Date('2026-12-18T15:31:00Z'),
      conn,
      deps: { secondLook, winback },
    });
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

    const res = await runWeeklyAutoFollowupEmails({
      now: new Date('2026-12-18T15:31:00Z'),
      conn,
      deps: { secondLook, winback },
    });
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

  test('hasRecentCrossQueueMarketingEmail pairs sent_at for accepted rows and COALESCE(updated_at,created_at) only for uncertain handoffs', async () => {
    let emailChain = null;
    const conn = jest.fn((table) => {
      if (table === 'email_messages') {
        emailChain = makeQueryChain({ id: 'msg-uncertain-1' });
        return emailChain;
      }
      return makeQueryChain(null);
    });

    const hit = await hasRecentCrossQueueMarketingEmail(conn, 'alex@example.com', new Date('2026-12-18T15:00:00Z'), {
      ownTemplates: ['estimate.second_look'],
      otherSendTable: 'lead_followup_winback_sends',
      cooldownDays: 14,
    });
    expect(hit).toBe(true);
    expect(emailChain.whereNotNull).toHaveBeenCalledWith('sent_at');
    expect(emailChain.whereNull).toHaveBeenCalledWith('sent_at');
    expect(emailChain.whereRaw).toHaveBeenCalledWith(
      "LOWER(COALESCE(provider_handoff_phase, '')) = ?",
      ['started'],
    );
    expect(emailChain.whereRaw).toHaveBeenCalledWith(
      'COALESCE(updated_at, created_at) >= ?',
      [expect.any(Date)],
    );
    expect(emailChain.orWhere).not.toHaveBeenCalledWith('updated_at', '>=', expect.any(Date));
  });

  test('planOfferCrossQueueGuard is a zero-DB no-op while auto gate is off and blocks bidirectionally when on', async () => {
    const conn = jest.fn(() => { throw new Error('must not query when auto gate off'); });
    delete process.env.GATE_FOLLOWUP_EMAILS_AUTO;
    expect(await planOfferCrossQueueGuard(conn, 'alex@example.com')).toBeNull();
    expect(conn).not.toHaveBeenCalled();

    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    const seenTables = [];
    const liveConn = jest.fn((table) => {
      seenTables.push(table);
      if (table === 'lead_followup_winback_sends') return makeQueryChain({ id: 'wb-1' });
      return makeQueryChain(null);
    });
    const verdict = await planOfferCrossQueueGuard(liveConn, 'alex@example.com', new Date('2026-12-18T15:00:00Z'));
    expect(verdict).toEqual({ reason: 'CROSS_QUEUE_COOLDOWN', retryable: true });
    expect(seenTables).toEqual(['estimate_second_look_sends', 'lead_followup_winback_sends']);
  });

  test('production runWeeklyAutoFollowupEmails omits pinned now for Second-Look and fails job_health on per-recipient failures', async () => {
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
    process.env.GATE_NEW_LEAD_FOLLOWUP_WINBACK = 'true';
    const conn = jest.fn(() => makeQueryChain({ cnt: '0' }));
    const secondLook = {
      listSecondLookCandidates: jest.fn(async () => ({ candidates: [{ estimateId: 'est-1' }] })),
      approveAndSendSecondLook: jest.fn(async () => ({ ok: true, sent: 0, skipped: 0, failed: 1 })),
    };
    const winback = {
      MAX_WINBACK_BATCH: 20,
      getFollowUpQueue: jest.fn(async () => ({ winback: [{ leadId: 'lead-1' }], counts: { winbackWeeklyRemaining: 20 } })),
      approveAndSendWinback: jest.fn(async () => ({ sent: 1, skipped: 0, failed: 0 })),
    };

    jest.useFakeTimers({ now: new Date('2026-12-18T15:31:00Z') });
    try {
      await expect(runWeeklyAutoFollowupEmails({ conn, deps: { secondLook, winback } }))
        .rejects.toThrow(/second_look:failed_1/);
      expect(secondLook.approveAndSendSecondLook).toHaveBeenCalledWith(expect.objectContaining({
        now: undefined,
        requireAutoGate: true,
      }));
      expect(winback.approveAndSendWinback).toHaveBeenCalledWith(expect.objectContaining({
        now: undefined,
        requireAutoGate: true,
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  test('estimate-second-look provider boundary stops mid-batch if GATE_ESTIMATE_SECOND_LOOK flips off', async () => {
    const secondLook = require('../services/estimate-second-look');
    delete process.env.GATE_ESTIMATE_SECOND_LOOK;
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';

    const verdict = await secondLook._private.secondLookMayStillSend(
      '11111111-1111-4111-8111-111111111111',
      'alex@example.com',
      { lookbackCutoff: new Date('2026-06-01T00:00:00Z'), requireAutoGate: true },
    );
    expect(verdict).toEqual({ ok: false, reason: 'second_look_gate_disabled' });
  });

  test('verifySecondLookCurrentPricing rejects obsolete v4.2 quotes, non-SERVER authority, and unverifiable quotes using live engine', async () => {
    const persistence = require('../services/admin-estimate-persistence');
    const engineInputs = {
      homeSqFt: 8000,
      propertyType: 'residential',
      services: { pest: { enabled: true, frequency: 'quarterly' } },
    };
    // Run the real pricing engine (skipping DB config sync) to capture today's authoritative 8,000 sq ft price.
    const live = await persistence.serverRecomputeFromEstimateData(
      { engineInputs },
      { needsSync: () => false, replaySavedPricingKnobs: false, withTrustedCatalogPricing: async (i) => i },
    );
    expect(live.recomputed).toBe(true);
    expect(live.serverTotals.annualTotal).toBeGreaterThan(512);

    const recomputeLive = (fresh) => persistence.serverRecomputeFromEstimateData(fresh, {
      needsSync: () => false,
      replaySavedPricingKnobs: false,
      withTrustedCatalogPricing: async (i) => i,
    });
    const pricingOpts = { recomputeFn: recomputeLive, withTrustedCatalogPricing: async (i) => i };

    // 1. Obsolete 8,000 sq ft v4.2 quote saved at $128/visit ($512/yr) must be rejected as price_outdated.
    const obsoleteEst = {
      pricing_authority: 'SERVER',
      pricing_version: 'v4.2',
      annual_total: 512,
      monthly_total: 42.67,
      onetime_total: 0,
      estimate_data: {
        engineInputs,
        result: { recurring: { totalAnnual: 512, totalMonthly: 42.67 }, oneTime: { total: 0 } },
      },
    };
    expect(await verifySecondLookCurrentPricing(obsoleteEst, pricingOpts))
      .toEqual({ ok: false, reason: 'price_outdated' });

    // 2. Non-SERVER authority rejected.
    expect(await verifySecondLookCurrentPricing({ ...obsoleteEst, pricing_authority: 'CLIENT_FALLBACK' }, pricingOpts))
      .toEqual({ ok: false, reason: 'pricing_authority_required' });

    // 3. Unverifiable quote with no replayable inputs rejected.
    expect(await verifySecondLookCurrentPricing({ pricing_authority: 'SERVER', annual_total: 512, estimate_data: {} }, pricingOpts))
      .toEqual({ ok: false, reason: 'price_unverifiable' });

    // 4. One-cent discrepancy rejected (exact integer cents, never loose tolerance).
    const offByOneCent = {
      ...obsoleteEst,
      annual_total: Number((live.serverTotals.annualTotal - 0.01).toFixed(2)),
      monthly_total: live.serverTotals.monthlyTotal,
      onetime_total: live.serverTotals.onetimeTotal,
      estimate_data: { engineInputs, result: live.serverResult },
    };
    expect(await verifySecondLookCurrentPricing(offByOneCent, pricingOpts))
      .toEqual({ ok: false, reason: 'price_outdated' });

    // 5. Expired first-visit discount ($50 off first year) rejected as discounted_quote or price_outdated.
    const discountedEst = {
      pricing_authority: 'SERVER',
      pricing_version: 'v4.2',
      annual_total: live.serverTotals.annualTotal,
      monthly_total: live.serverTotals.monthlyTotal,
      onetime_total: live.serverTotals.onetimeTotal,
      estimate_data: {
        engineInputs,
        firstVisitDiscount: { enabled: true, amount: 50 },
        result: {
          ...live.serverResult,
          recurring: { ...live.serverResult.recurring, year1: live.serverResult.recurring.year1 - 50 },
        },
      },
    };
    expect(await verifySecondLookCurrentPricing(discountedEst, pricingOpts))
      .toEqual({ ok: false, reason: 'discounted_quote' });

    // 6. Non-pest service (mosquito) excluded from unattended standard-pest pricing automation.
    const mosquitoEst = {
      pricing_authority: 'SERVER',
      pricing_version: 'v4.2',
      annual_total: 765,
      monthly_total: 63.75,
      onetime_total: 0,
      estimate_data: {
        engineInputs: { homeSqFt: 2500, propertyType: 'residential', services: { mosquito: { enabled: true } } },
        result: { recurring: { totalAnnual: 765, totalMonthly: 63.75 }, oneTime: { total: 0 } },
      },
    };
    expect(await verifySecondLookCurrentPricing(mosquitoEst, pricingOpts))
      .toEqual({ ok: false, reason: 'unsupported_auto_service' });

    // 7. Initial roach price override rejected (prevents reviving discounted initial roach quotes).
    const roachOverrideEst = {
      ...obsoleteEst,
      annual_total: live.serverTotals.annualTotal,
      monthly_total: live.serverTotals.monthlyTotal,
      onetime_total: live.serverTotals.onetimeTotal,
      estimate_data: {
        engineInputs: {
          ...engineInputs,
          services: { pest: { enabled: true, frequency: 'quarterly', initialRoachPriceOverride: 25 } },
        },
        result: live.serverResult,
      },
    };
    expect(await verifySecondLookCurrentPricing(roachOverrideEst, pricingOpts))
      .toEqual({ ok: false, reason: 'unsupported_auto_service' });

    // 8. Retired Tree & Shrub light tier throws failClosed 400 -> skipped individually, NOT PRICING_OUTAGE.
    const retiredTsEst = {
      pricing_authority: 'SERVER',
      annual_total: 400,
      estimate_data: {
        engineInputs: { homeSqFt: 2000, propertyType: 'single_family', services: { treeShrub: { enabled: true, tier: 'light' } } },
      },
    };
    expect(await verifySecondLookCurrentPricing(retiredTsEst, { ...pricingOpts, throwOnOutage: true }))
      .toEqual({ ok: false, reason: 'price_unverifiable' });

    // 9. Standard residential property types ('single_family' and 'Single Family') matching live totals pass.
    for (const propertyType of ['single_family', 'Single Family']) {
      const sfInputs = { ...engineInputs, propertyType };
      const sfLive = await recomputeLive({ engineInputs: sfInputs });
      const sfEst = {
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
        annual_total: sfLive.serverTotals.annualTotal,
        monthly_total: sfLive.serverTotals.monthlyTotal,
        onetime_total: sfLive.serverTotals.onetimeTotal,
        updated_at: new Date('2026-12-18T15:00:00.100Z'),
        estimate_data: { engineInputs: sfInputs, result: sfLive.serverResult },
      };
      expect(await verifySecondLookCurrentPricing(sfEst, pricingOpts)).toEqual({ ok: true });
    }

    // 10. Quote matching today's exact live engine totals passes.
    const currentEst = {
      pricing_authority: 'SERVER',
      pricing_version: 'v4.2',
      annual_total: live.serverTotals.annualTotal,
      monthly_total: live.serverTotals.monthlyTotal,
      onetime_total: live.serverTotals.onetimeTotal,
      updated_at: new Date('2026-12-18T15:00:00.100Z'),
      estimate_data: { engineInputs, result: live.serverResult },
    };
    expect(await verifySecondLookCurrentPricing(currentEst, pricingOpts))
      .toEqual({ ok: true });

    // 11. sameEstimatePricingSnapshot catches same-second millisecond edits and estimate_data input changes.
    expect(sameEstimatePricingSnapshot(currentEst, { ...currentEst })).toBe(true);
    expect(sameEstimatePricingSnapshot(currentEst, { ...currentEst, updated_at: new Date('2026-12-18T15:00:00.250Z') })).toBe(false);
    expect(sameEstimatePricingSnapshot(currentEst, {
      ...currentEst,
      estimate_data: { engineInputs: { ...engineInputs, homeSqFt: 8500 }, result: live.serverResult },
    })).toBe(false);
  });

  test('verifySecondLookCurrentPricing signals infrastructureError=true when unattended DB pricing settings cannot load', async () => {
    const dbBridge = require('../services/pricing-engine/db-bridge');
    const spy = jest.spyOn(dbBridge, 'withSettingsForUnattendedPrice').mockResolvedValue({ priced: false, reason: 'not_loaded' });
    try {
      const est = {
        pricing_authority: 'SERVER',
        annual_total: 448,
        monthly_total: 37.33,
        onetime_total: 0,
        estimate_data: {
          engineInputs: { homeSqFt: 2000, propertyType: 'residential', services: { pest: { enabled: true, frequency: 'quarterly' } } },
        },
      };
      expect(await verifySecondLookCurrentPricing(est, { withTrustedCatalogPricing: async (i) => i }))
        .toEqual({ ok: false, reason: 'pricing_outage', infrastructureError: true });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('autoWinbackLeadQuietBlock skips leads with future scheduled callbacks before DB query', async () => {
    const conn = jest.fn(() => { throw new Error('must short-circuit on future callback'); });
    const now = new Date('2026-12-18T15:00:00Z');
    const blocked = await autoWinbackLeadQuietBlock(conn, { id: 'lead-1', next_follow_up_at: '2026-12-20T14:00:00Z' }, now);
    expect(blocked).toBe('active_follow_up');
    expect(conn).not.toHaveBeenCalled();
  });

  test('skips Waves Big 6 company holidays including Christmas Day (Fri Dec 25) and New Year Day (Fri Jan 1) with zero DB/lock calls', async () => {
    process.env.GATE_FOLLOWUP_EMAILS_AUTO = 'true';
    const runExclusiveFn = jest.fn();
    const runWeeklyFn = jest.fn();
    const conn = jest.fn(() => { throw new Error('must not query DB on company holiday'); });

    const holidayDays = [
      new Date('2026-12-25T15:31:00Z'), // Fri Christmas Day 10:31 AM ET
      new Date('2027-01-01T15:31:00Z'), // Fri New Year's Day 10:31 AM ET
      new Date('2028-07-04T14:31:00Z'), // Tue 4th of July 10:31 AM ET
    ];
    for (const day of holidayDays) {
      expect(isClosedCompanyHoliday(day)).toBe(true);
      expect(await runAutoFollowupEmailsTick({ now: day, runExclusiveFn, runWeeklyFn }))
        .toEqual({ ok: true, skipped: 'company_holiday' });
      expect(await runWeeklyAutoFollowupEmails({ now: day, conn }))
        .toEqual({ ok: true, skipped: 'company_holiday', secondLook: null, winback: null });
    }
    expect(runExclusiveFn).not.toHaveBeenCalled();
    expect(runWeeklyFn).not.toHaveBeenCalled();
    expect(conn).not.toHaveBeenCalled();

    // Non-holiday Friday and observed weekday (actual-date-only rule) are not closed.
    expect(isClosedCompanyHoliday(new Date('2026-12-18T15:31:00Z'))).toBe(false);
    expect(isClosedCompanyHoliday(new Date('2026-07-03T14:31:00Z'))).toBe(false);
  });
});
