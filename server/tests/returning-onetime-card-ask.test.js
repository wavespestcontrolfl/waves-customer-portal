'use strict';

// Guards for GATE_CARD_ASK_RETURNING_ONETIME (returning cardless self-pay one-time card ask):
// - Fail-closed on gate off, missing SINCE, pre-cutoff backlog, saved-card lookup errors,
//   plan-member / live recurring exclusions, and 30-day per-customer cooldown (including
//   standalone customer-scoped appointment_card_requests with scheduled_service_id IS NULL).
// - Shadow mode never widens sweeps (zero Auto Pay enrollment in shadow).
// - Live sweeps confirm returning customers are cardless and pass skipAutoSecure so sweeps
//   never enroll returning customers in account-level Auto Pay.
// - First-time customers preserve lifetime once-ever dedupe even when gate is live.
// - Direct triggers serialize claim + dispatch on customer-comms lock and recheck eligibility
//   at immediate dispatch and quiet-hours deferred replay (honoring overnight kill switch / conversion).

const knexFactory = require('knex');
const {
  evaluateReturningOneTimeCardAsk,
  RETURNING_ONETIME_COOLDOWN_DAYS,
} = require('../services/appointment-card-request');
const {
  returningCardInviteWindow,
  returningSweepCardlessCheck,
  preBudgetReturningCardlessOk,
  recheckReturningOneTimeLive,
  claimReturningCardLinkSerialized,
  claimExternalCardLinkWithReturningGuard,
  dispatchReturningWithCustomerLock,
  applyReturningInviteDedupeFilters,
  loadLockedCardInviteHistory,
} = require('../services/returning-onetime-card-ask');
const { deferredSmsHandoff } = require('../services/messaging/deferred-replay-registry');
const paymentConsents = require('../services/payment-method-consents');
const secureAppointmentPlans = require('../services/secure-appointment-plans');

function makeReturningDb({
  customer = { id: 'cust-ret', waveguard_tier: null, monthly_rate: null },
  liveRecurring = null,
  recentReq = null,
  recentStamp = null,
  throwOn = null,
} = {}) {
  return (table) => {
    const chain = {
      _table: table,
      where(...args) {
        if (typeof args[0] === 'function') args[0](chain);
        return chain;
      },
      orWhere(...args) {
        if (typeof args[0] === 'function') args[0](chain);
        return chain;
      },
      whereNull() { return chain; },
      orWhereNotNull() { return chain; },
      whereNotIn() { return chain; },
      whereRaw() { return chain; },
      orWhereRaw() { return chain; },
      join() { return chain; },
      leftJoin() { return chain; },
      first() {
        if (throwOn === table) return Promise.reject(new Error(`${table} db error`));
        if (table === 'customers') return Promise.resolve(customer);
        if (table === 'scheduled_services as rec') return Promise.resolve(liveRecurring);
        if (table === 'appointment_card_requests as r') return Promise.resolve(recentReq);
        if (table === 'scheduled_services') return Promise.resolve(recentStamp);
        return Promise.resolve(null);
      },
    };
    return chain;
  };
}

describe('GATE_CARD_ASK_RETURNING_ONETIME (returning cardless one-time card ask)', () => {
  const ORIG_MODE = process.env.GATE_CARD_ASK_RETURNING_ONETIME;
  const ORIG_SINCE = process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE;
  const NOW = new Date('2026-12-20T15:00:00Z');
  const SINCE = '2026-12-15T13:00:00Z';
  const BASE_VISIT = {
    id: 'visit-new-1',
    customer_id: 'cust-ret',
    service_type: 'One-Time Pest Control Service',
    estimated_price: '250.00',
    is_recurring: false,
    recurring_parent_id: null,
    recurring_pattern: null,
    is_callback: false,
    created_at: '2026-12-16T14:00:00Z',
  };

  afterEach(() => {
    jest.restoreAllMocks();
    if (ORIG_MODE === undefined) delete process.env.GATE_CARD_ASK_RETURNING_ONETIME;
    else process.env.GATE_CARD_ASK_RETURNING_ONETIME = ORIG_MODE;
    if (ORIG_SINCE === undefined) delete process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE;
    else process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = ORIG_SINCE;
  });

  test('gate off or missing SINCE fails closed to existing_customer', async () => {
    delete process.env.GATE_CARD_ASK_RETURNING_ONETIME;
    delete process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE;
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'existing_customer' });

    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'existing_customer' });
  });

  test('pre-cutoff backlog visit is skipped even when gate is live', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    const backlogVisit = { ...BASE_VISIT, created_at: '2026-12-14T18:00:00Z' };
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: backlogVisit, now: NOW }))
      .toEqual({ allow: false, reason: 'existing_customer' });
  });

  test('live gate admits eligible returning cardless one-time visit created at/after cutoff', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: true, reason: 'returning_onetime_allowed' });
  });

  test('shadow mode never allows send AND never opens sweep window (prevents Auto Pay enrollment in shadow)', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'shadow';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'returning_onetime_shadow' });
    expect(returningCardInviteWindow(NOW)).toBeNull();

    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    expect(returningCardInviteWindow(NOW)).toMatchObject({ sinceDate: new Date(SINCE) });
  });

  test('returningSweepCardlessCheck & preBudgetReturningCardlessOk fail closed on saved cards before consuming sweep budget', async () => {
    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce(null);
    expect(await returningSweepCardlessCheck('cust-cardless')).toBe(true);

    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce({ id: 'pm_1' });
    expect(await returningSweepCardlessCheck('cust-saved')).toBe(false);

    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockRejectedValueOnce(new Error('stripe err'));
    expect(await returningSweepCardlessCheck('cust-err')).toBe(false);

    // First-time visit skips pre-budget card check; returning customer with saved card is skipped pre-budget.
    expect(await preBudgetReturningCardlessOk({ customer_id: 'c-first', is_returning_customer: false })).toBe(true);
    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce({ id: 'pm_ret' });
    expect(await preBudgetReturningCardlessOk({ customer_id: 'c-ret', is_returning_customer: true })).toBe(false);
  });

  test('legacy gate-off dedupe stays visit-linked; live returning cooldown uses sent_at + standalone setup invites while preserving first-timer dedupe', async () => {
    const pgKnex = knexFactory({ client: 'pg' });
    // Gate off -> exact legacy visit-linked join only (never suppressed by standalone setup rows).
    delete process.env.GATE_CARD_ASK_RETURNING_ONETIME;
    const offSql = applyReturningInviteDedupeFilters(pgKnex('scheduled_services as s'), pgKnex, null).toSQL();
    expect(offSql.sql).toContain('inner join "scheduled_services" as "v"');
    expect(offSql.sql).not.toContain('rs"."customer_id"');

    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    const win = returningCardInviteWindow(NOW);
    const liveSql = applyReturningInviteDedupeFilters(pgKnex('scheduled_services as s'), pgKnex, win).toSQL();
    expect(liveSql.sql).toContain('inner join "scheduled_services" as "v"');
    expect(liveSql.sql).toContain('"r"."sent_at" >= ?');
    expect(liveSql.sql).toContain('"rs"."scheduled_service_id" is null');
    expect(liveSql.sql).toContain('"rs"."sent_at" >= ?');
    expect(liveSql.sql).toContain('not exists (select 1 from "scheduled_services" as "done"');

    const makeTrx = (priorCompleted) => {
      const joins = [];
      const whereCalls = [];
      const trx = (table) => {
        const ch = {
          join(...args) { joins.push([table, ...args]); return ch; },
          where(...args) {
            whereCalls.push([table, ...args]);
            if (typeof args[0] === 'function') args[0](ch);
            return ch;
          },
          orWhere(...args) {
            whereCalls.push([table, ...args]);
            if (typeof args[0] === 'function') args[0](ch);
            return ch;
          },
          whereNotNull() { return ch; },
          whereRaw() { return ch; },
          first() {
            if (table === 'scheduled_services as done') return Promise.resolve(priorCompleted);
            if (table === 'appointment_card_requests as r') return Promise.resolve({ id: 'old-req' });
            return Promise.resolve(null);
          },
        };
        return ch;
      };
      trx._joins = joins;
      trx._whereCalls = whereCalls;
      return trx;
    };

    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValue(null);
    const firstTimerTrx = makeTrx(null);
    const ftRes = await loadLockedCardInviteHistory(firstTimerTrx, BASE_VISIT, NOW);
    expect(ftRes.isReturning).toBe(false);
    expect(firstTimerTrx._joins.some(([t]) => t === 'appointment_card_requests as r')).toBe(true);

    const returningTrx = makeTrx({ id: 'done-1' });
    const retRes = await loadLockedCardInviteHistory(returningTrx, BASE_VISIT, NOW);
    expect(retRes.isReturning).toBe(true);
    expect(returningTrx._whereCalls.some(([t, col, op]) => t === 'appointment_card_requests as r' && col === 'r.sent_at' && op === '>=')).toBe(true);
  });

  test('claimReturningCardLinkSerialized locks customer-comms + previsit-card-invite and blocks concurrent cooldown race', async () => {
    const rawCalls = [];
    const makeLockDb = (opts = {}) => {
      const inner = makeReturningDb(opts);
      const trx = (table) => inner(table);
      trx.raw = jest.fn(async (sql, bindings) => { rawCalls.push([sql, bindings]); return { rows: [] }; });
      return { transaction: jest.fn(async (fn) => fn(trx)) };
    };
    const claimFn = jest.fn(async () => true);

    const ok = await claimReturningCardLinkSerialized(makeLockDb(), {
      visit: BASE_VISIT, stamp: NOW, token: 'tok-1', claimFn, now: NOW,
    });
    expect(ok).toEqual({ claimed: true, reason: null });
    expect(claimFn).toHaveBeenCalledTimes(1);
    expect(rawCalls[0][0]).toContain('pg_advisory_xact_lock');
    expect(rawCalls[0][1]).toEqual([`customer-comms:${BASE_VISIT.customer_id}`]);
    expect(rawCalls[1][1]).toEqual(['previsit-card-invite', String(BASE_VISIT.customer_id)]);

    claimFn.mockClear();
    const blocked = await claimReturningCardLinkSerialized(makeLockDb({ recentStamp: { id: 'visit-other' } }), {
      visit: BASE_VISIT, stamp: NOW, token: 'tok-2', claimFn, now: NOW,
    });
    expect(blocked).toEqual({ claimed: false, reason: 'returning_recent_card_ask' });
    expect(claimFn).not.toHaveBeenCalled();
  });

  test('dispatchReturningWithCustomerLock & recheckReturningOneTimeLive reload live visit, pass trx dbh, and recheck kill switch, plan conversion, and saved card', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    const cardSpy = jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValue(null);

    const makeLockDb = (opts = {}) => {
      const inner = makeReturningDb(opts);
      const liveVisit = opts.liveVisit !== undefined ? opts.liveVisit : { ...BASE_VISIT, status: 'confirmed' };
      let svcCalls = 0;
      const trx = (table) => {
        if (table === 'scheduled_services') {
          svcCalls += 1;
          if (svcCalls === 1) return { where() { return this; }, first: async () => liveVisit };
        }
        return inner(table);
      };
      trx.raw = jest.fn(async () => ({ rows: [] }));
      return { trx, transaction: jest.fn(async (fn) => fn(trx)) };
    };

    // Eligible live returning cardless customer dispatches under customer-comms lock and passes trx to saved-card lookup.
    const dispatchFn = jest.fn(async () => ({ sent: true }));
    const lock1 = makeLockDb();
    const sent = await dispatchReturningWithCustomerLock(lock1, BASE_VISIT, dispatchFn, NOW);
    expect(sent).toEqual({ blockedReason: null, result: { sent: true } });
    expect(dispatchFn).toHaveBeenCalledTimes(1);
    expect(cardSpy).toHaveBeenCalledWith(BASE_VISIT.customer_id, { dbh: lock1.trx });

    // Visit cancelled or repriced to $0 after initial read blocks dispatch under lock.
    dispatchFn.mockClear();
    const cancelled = await dispatchReturningWithCustomerLock(makeLockDb({ liveVisit: { ...BASE_VISIT, status: 'cancelled' } }), BASE_VISIT, dispatchFn, NOW);
    expect(cancelled).toEqual({ blockedReason: 'visit_not_live', result: null });
    expect(dispatchFn).not.toHaveBeenCalled();

    const reassigned = await dispatchReturningWithCustomerLock(makeLockDb({ liveVisit: { ...BASE_VISIT, customer_id: 'other-cust' } }), BASE_VISIT, dispatchFn, NOW);
    expect(reassigned).toEqual({ blockedReason: 'visit_missing_or_reassigned', result: null });
    expect(dispatchFn).not.toHaveBeenCalled();

    // Plan conversion after claim blocks dispatch under lock.
    const converted = await dispatchReturningWithCustomerLock(makeLockDb({ liveRecurring: { id: 'rec-new' } }), BASE_VISIT, dispatchFn, NOW);
    expect(converted).toEqual({ blockedReason: 'existing_recurring_customer', result: null });
    expect(dispatchFn).not.toHaveBeenCalled();

    // External/composer claim routes returning one-time visits through serialized cooldown check,
    // while preserving the existing direct-rodent setup disclosure exception.
    const rawClaim = jest.fn(async () => true);
    const makeExtDb = () => {
      let extCalls = 0;
      const extDb = jest.fn((table) => {
        if (table === 'scheduled_services') {
          extCalls += 1;
          return {
            where() { return this; },
            whereRaw() { return this; },
            first: async () => (extCalls === 1 ? { id: BASE_VISIT.id, customer_id: BASE_VISIT.customer_id } : { id: 'done-prior' }),
          };
        }
        return makeReturningDb()(table);
      });
      extDb.transaction = jest.fn(async (fn) => {
        const inner = makeReturningDb({ recentStamp: { id: 'visit-other' } });
        const trx = (t) => inner(t);
        trx.raw = jest.fn(async () => ({ rows: [] }));
        return fn(trx);
      });
      return extDb;
    };
    jest.spyOn(secureAppointmentPlans, 'resolveDirectRodentSetupObligation').mockResolvedValueOnce(0);
    expect(await claimExternalCardLinkWithReturningGuard(makeExtDb(), { visitId: BASE_VISIT.id, stamp: NOW, token: 'tok', rawClaimFn: rawClaim })).toBe(false);
    expect(rawClaim).not.toHaveBeenCalled();

    jest.spyOn(secureAppointmentPlans, 'resolveDirectRodentSetupObligation').mockResolvedValueOnce(99);
    expect(await claimExternalCardLinkWithReturningGuard(makeExtDb(), { visitId: BASE_VISIT.id, stamp: NOW, token: 'tok', rawClaimFn: rawClaim })).toBe(true);
    expect(rawClaim).toHaveBeenCalledTimes(1);

    // Kill switch flipped off overnight blocks replay.
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'off';
    expect(await recheckReturningOneTimeLive(makeReturningDb(), BASE_VISIT, NOW)).toBe('returning_gate_off');

    // Saved card added overnight blocks replay.
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce({ id: 'pm_new' });
    expect(await recheckReturningOneTimeLive(makeReturningDb(), BASE_VISIT, NOW)).toBe('saved_card_on_file');
  });

  test('fails closed on saved-card lookup error and blocks recurring, callbacks, always-free, plan members, and 30-day cooldown', async () => {
    process.env.GATE_CARD_ASK_RETURNING_ONETIME = 'live';
    process.env.GATE_CARD_ASK_RETURNING_ONETIME_SINCE = SINCE;
    expect(RETURNING_ONETIME_COOLDOWN_DAYS).toBe(30);

    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: BASE_VISIT, savedMethodLookupFailed: true, now: NOW }))
      .toEqual({ allow: false, reason: 'saved_method_lookup_failed' });
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, is_recurring: true }, now: NOW })).allow).toBe(false);
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, is_callback: true }, now: NOW })).allow).toBe(false);
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, followup_included: true }, now: NOW })).allow).toBe(false);
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, estimated_price: 0 }, now: NOW })).allow).toBe(false);
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, estimated_price: null }, now: NOW })).allow).toBe(false);
    expect((await evaluateReturningOneTimeCardAsk(makeReturningDb(), { visit: { ...BASE_VISIT, service_type: 'Pest Control Re-Service' }, now: NOW })).allow).toBe(false);
    expect(deferredSmsHandoff('appointment_card_request_deferred', {})).toBeUndefined();
    expect(typeof deferredSmsHandoff('appointment_card_request_deferred', { returning_onetime_card_ask: true })).toBe('function');
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb({ customer: { id: 'cust-ret', waveguard_tier: 'gold', monthly_rate: 49 } }), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'existing_plan_member' });
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb({ liveRecurring: { id: 'rec-1' } }), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'existing_recurring_customer' });
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb({ recentReq: { id: 'req-recent' } }), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'returning_recent_card_ask' });
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb({ recentStamp: { id: 'visit-recent' } }), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'returning_recent_card_ask' });
    expect(await evaluateReturningOneTimeCardAsk(makeReturningDb({ throwOn: 'customers' }), { visit: BASE_VISIT, now: NOW }))
      .toEqual({ allow: false, reason: 'returning_check_failed' });
  });
});
