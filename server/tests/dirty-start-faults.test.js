'use strict';
/**
 * Dirty-start fault-injection suite (Phase 1 Step 4, owner 2026-12-15).
 *
 * Tests 15 concrete dirty-start failure modes (3 faults x top 5 operational jobs):
 *   1. Email sync: expired Gmail history cursor (404/backlog), double cron tick
 *      coalescing, and stale crash-restart reclaim of deferred classifications.
 *   2. Stripe webhooks: duplicate completed delivery, in-flight/missing-row 503
 *      race, and crash-restart stale/error reclaim + stale saved-card PI rejection.
 *   3. Auto-dispatch: double cron tick advisory-lock skip, mid-run stale placement
 *      mutation refusal, and crash-restart catch-up settlement + bounce guard.
 *   4. Billing closeout: monthly collection-lock contention deferral, stale
 *      catch-up already-paid skip, and crash/catch-up prior-failed-attempt fence.
 *   5. SMS & call intake: duplicate Twilio MessageSid dedupe, fail-open ownership
 *      safety (never releasing sibling claim), and dead-process boot settlement +
 *      concurrent call-recording claim refusal.
 */

const { etDateString } = require('../utils/datetime-et');

function makeThenable(resultFn, extras = {}) {
  const b = {};
  for (const m of [
    'from', 'where', 'andWhere', 'orWhere', 'whereIn', 'orWhereIn', 'whereNotIn', 'orWhereNotIn',
    'whereNot', 'whereNull', 'orWhereNull', 'whereNotNull', 'orWhereNotNull',
    'whereRaw', 'andWhereRaw', 'orWhereRaw', 'whereExists', 'whereNotExists',
    'distinct', 'select', 'orderBy', 'limit',
    'update', 'insert', 'returning', 'count', 'pluck', 'join', 'leftJoin',
    'onConflict', 'ignore', 'del',
  ]) {
    b[m] = jest.fn((first) => {
      if (typeof first === 'function') first.call(b, b);
      return b;
    });
  }
  b.first = jest.fn(() => Promise.resolve(null));
  Object.assign(b, extras);
  b.then = (resolve, reject) => Promise.resolve(resultFn()).then(resolve, reject);
  return b;
}

describe('Dirty-start fault injection (3 faults x top 5 jobs)', () => {
  // ── Job 1: Email Sync ─────────────────────────────────────────────────────
  describe('1. Email sync dirty-start faults', () => {
    test('1.1 expired Gmail history cursor bounds recovery window, flags >14d gap, and keeps backfill silent', () => {
      const {
        isHistoryExpiredError,
        buildRecoveryPlan,
        buildRecoveryListQuery,
        customerEmailBellEligible,
      } = require('../services/email/email-sync');

      expect(isHistoryExpiredError({ code: 404 })).toBe(true);
      expect(isHistoryExpiredError({ response: { status: 404 } })).toBe(true);
      expect(isHistoryExpiredError({ code: 'HISTORY_BACKLOG_EXCEEDED' })).toBe(true);
      expect(isHistoryExpiredError({ code: 500 })).toBe(false);

      const now = new Date('2026-12-15T15:00:00Z');
      const oldOutage = buildRecoveryPlan({ last_sync_at: '2026-11-01T15:00:00Z', errors: null }, now);
      expect(oldOutage.gapTruncated).toBe(true);
      expect(oldOutage.query).toBe(buildRecoveryListQuery({ last_sync_at: '2026-11-01T15:00:00Z', errors: null }, now));
      const lookbackDays = (now.getTime() - oldOutage.windowStartAt.getTime()) / (24 * 3600 * 1000);
      expect(lookbackDays).toBeCloseTo(14, 1);

      // Untrusted error state ignores recent last_sync_at and falls back to full 14d recovery
      const errored = buildRecoveryPlan({ last_sync_at: '2026-12-15T14:55:00Z', errors: 'partial failure' }, now);
      expect(errored.gapTruncated).toBe(false);
      expect((now.getTime() - errored.windowStartAt.getTime()) / (24 * 3600 * 1000)).toBeCloseTo(14, 1);

      // Recovery backfill messages must never ring live owner phone bells
      expect(customerEmailBellEligible({
        customerId: 'cust-1',
        classification: 'customer_reply',
        receivedAt: now.toISOString(),
        backfill: true,
        now: now.getTime(),
      })).toBe(false);
    });

    test('1.2 overlapping double cron ticks coalesce behind SYNC_IN_FLIGHT without double-running Gmail', async () => {
      let releaseConnect;
      const connectGate = new Promise((r) => { releaseConnect = r; });
      const isConnected = jest.fn(() => connectGate);

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../services/email/gmail-client', () => ({ isConnected }));
        jest.doMock('../models/db', () => jest.fn(() => makeThenable(() => [])));
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const { syncEmails } = require('../services/email/email-sync');

        const first = syncEmails();
        const second = syncEmails();
        releaseConnect(false);
        const [r1, r2] = await Promise.all([first, second]);
        expect(r1).toEqual({ newEmails: 0, error: 'Gmail not connected' });
        expect(r2).toEqual(r1);
        expect(isConnected).toHaveBeenCalledTimes(1);
      });
    });

    test('1.3 crashed deferred classification claim past lease window is reclaimed on restart; active sweep skips overlap', async () => {
      const now = new Date('2026-12-15T15:00:00Z');
      const staleRow = {
        id: 'email-stale-1',
        from_address: 'client@example.com',
        subject: 'Need pest service',
        body_text: 'Ants in kitchen',
        received_at: new Date('2026-12-15T14:00:00Z'),
        auto_action: 'classify_cap_processing',
        updated_at: new Date('2026-12-15T14:30:00Z'),
      };
      const updates = [];
      const whereInArgs = [];
      let releaseLlm;
      const llmGate = new Promise((r) => { releaseLlm = r; });

      await jest.isolateModulesAsync(async () => {
        const dbMock = jest.fn((table) => {
          if (table === 'system_settings') {
            return makeThenable(() => [], { first: jest.fn().mockResolvedValue(null) });
          }
          if (table === 'emails') {
            let isUpdate = false;
            const b = makeThenable(() => (isUpdate ? 1 : [staleRow]), {
              whereIn: jest.fn((col, vals) => {
                whereInArgs.push({ col, vals });
                return b;
              }),
              count: jest.fn(() => makeThenable(() => [{ count: '0' }], { first: jest.fn().mockResolvedValue({ count: '0' }) })),
              update: jest.fn((payload) => {
                isUpdate = true;
                updates.push(payload);
                return Promise.resolve(1);
              }),
            });
            return b;
          }
          return makeThenable(() => []);
        });
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        jest.doMock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn().mockResolvedValue({ ok: true }) }));
        jest.doMock('../services/email/unlinked-email-bell', () => ({ maybeRingUnlinkedCustomerBell: jest.fn().mockResolvedValue(false) }));
        jest.doMock('../services/llm/call', () => ({
          dispatchWithFallback: jest.fn(() => llmGate),
        }));

        const classifier = require('../services/email/email-classifier');
        const firstSweep = classifier.sweepDeferredClassifications({ now, batchSize: 5 });
        const overlappingSweep = await classifier.sweepDeferredClassifications({ now, batchSize: 5 });
        expect(overlappingSweep).toBe(0);

        releaseLlm({
          ok: true,
          text: JSON.stringify({ category: 'customer_request', confidence: 0.9, summary: 'Ant inquiry' }),
        });
        const processed = await firstSweep;
        expect(processed).toBe(1);
        expect(whereInArgs.some((w) => w.col === 'auto_action' && w.vals.includes('classify_cap_processing'))).toBe(true);
        expect(updates.some((u) => u.auto_action === 'classify_cap_processing')).toBe(true);
        expect(updates.some((u) => u.classification === 'customer_request' && u.auto_action === null)).toBe(true);
      });
    });
  });

  // ── Job 2: Stripe Webhooks ────────────────────────────────────────────────
  describe('2. Stripe webhook dirty-start faults', () => {
    const {
      classifyExistingWebhookEvent,
      savedCardAttemptMatchesPaymentIntent,
      STALE_CLAIM_WINDOW_MS,
    } = require('../routes/stripe-webhook-helpers');

    test('2.1 duplicate delivery of an already-processed event classifies as duplicate (200 no-op)', () => {
      const now = Date.parse('2026-12-15T15:00:00Z');
      expect(classifyExistingWebhookEvent({
        processed: true,
        error: null,
        received_at: new Date(now - 10_000).toISOString(),
      }, { now })).toBe('duplicate');
    });

    test('2.2 fresh in-flight duplicate and vanished-row race classify as inflight (503 retryable)', () => {
      const now = Date.parse('2026-12-15T15:00:00Z');
      expect(classifyExistingWebhookEvent({
        processed: false,
        error: null,
        received_at: new Date(now - 30_000).toISOString(),
      }, { now })).toBe('inflight');
      expect(classifyExistingWebhookEvent(null, { now })).toBe('inflight');
    });

    test('2.3 crashed stale lease or failed attempt classifies as reclaim, and stale PI metadata is rejected', () => {
      const now = Date.parse('2026-12-15T15:00:00Z');
      expect(classifyExistingWebhookEvent({
        processed: false,
        error: 'transient db timeout',
        received_at: new Date(now - 10_000).toISOString(),
      }, { now })).toBe('reclaim');
      expect(classifyExistingWebhookEvent({
        processed: false,
        error: null,
        received_at: new Date(now - STALE_CLAIM_WINDOW_MS - 1000).toISOString(),
      }, { now })).toBe('reclaim');

      // Late webhook from an older saved-card attempt must not consume the current attempt fence
      const invoice = { id: 'inv-1', customer_id: 'cust-1' };
      const currentAttempt = {
        id: 'att-new',
        invoice_id: 'inv-1',
        status: 'claimed',
        resolved_at: null,
        stripe_payment_method_id: 'pm_1',
        stripe_payment_intent_id: null,
      };
      const stalePi = {
        id: 'pi_old',
        payment_method: 'pm_1',
        metadata: {
          source: 'admin_card_on_file',
          waves_invoice_id: 'inv-1',
          waves_customer_id: 'cust-1',
          saved_card_attempt_id: 'att-old',
        },
      };
      expect(savedCardAttemptMatchesPaymentIntent({
        attempt: currentAttempt,
        invoice,
        paymentIntent: stalePi,
      })).toBe(false);
    });
  });

  // ── Job 3: Auto-Dispatch ──────────────────────────────────────────────────
  describe('3. Auto-dispatch dirty-start faults', () => {
    test('3.1 double cron tick skips body via advisory lock and wasLockSkipped distinguishes machinery skips', async () => {
      await jest.isolateModulesAsync(async () => {
        const fakeConn = {
          query: jest.fn(async ({ text }) => {
            if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }] };
            return { rows: [] };
          }),
        };
        const dbMock = jest.fn(() => makeThenable(() => []));
        dbMock.client = {
          acquireConnection: jest.fn().mockResolvedValue(fakeConn),
          releaseConnection: jest.fn(),
        };
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

        const { runExclusive, wasLockSkipped } = require('../utils/cron-lock');
        const body = jest.fn();
        const result = await runExclusive('auto-dispatch-recurring', body, { waitForSlot: false });
        expect(body).not.toHaveBeenCalled();
        expect(result).toEqual({ skipped: true, reason: 'lease_held' });
        expect(wasLockSkipped(result)).toBe(true);
        expect(wasLockSkipped({ skipped: true, reason: 'gate_off' })).toBe(false);
      });
    });

    test('3.2 stale mid-run mutation (locked, Visit 1, rescheduled, or moved) fails revalidatePlacement as STALE_PLACEMENT', async () => {
      const scored = {
        id: 'svc-1',
        scheduled_date: '2026-12-20',
        window_start: '09:00',
        window_end: '10:00',
        technician_id: 'tech-1',
        status: 'confirmed',
        recurring_dispatch_due_date: '2026-12-20',
        is_recurring: true,
        recurring_parent_id: 'parent-1',
      };
      const variants = [
        { ...scored, auto_dispatch_locked: true },
        { ...scored, recurring_parent_id: null },
        { ...scored, status: 'rescheduled' },
        { ...scored, scheduled_date: '2026-12-21' },
      ];

      let idx = 0;
      await jest.isolateModulesAsync(async () => {
        const dbMock = jest.fn(() => makeThenable(() => [], {
          first: jest.fn(async () => variants[idx++]),
        }));
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const { revalidatePlacement } = require('../services/auto-dispatch/apply');

        for (let i = 0; i < variants.length; i += 1) {
          const check = await revalidatePlacement(scored);
          expect(check.ok).toBe(false);
          expect(check.code).toBe('STALE_PLACEMENT');
        }
      });
    });

    test('3.3 crash-restart catch-up settles dead running cron runs without looping, and bounce guard blocks ping-pong dates', async () => {
      const { runCatchUp } = require('../services/auto-dispatch/catch-up');
      const { assertNotBouncingBack } = require('../services/auto-dispatch/bounce-guard');

      // Dead cron run left 'running' -> settled to failed -> catch-up runs once
      const updateCalls = [];
      let runsRows = [{ triggered_by: 'cron', status: 'failed' }];
      const fakeDb = jest.fn(() => makeThenable(() => runsRows, {
        update: jest.fn((payload) => {
          updateCalls.push(payload);
          return Promise.resolve(1);
        }),
      }));
      fakeDb.fn = { now: () => new Date('2026-12-15T10:00:00Z') };

      const runAutoDispatch = jest.fn().mockResolvedValue({ moved: 2 });
      const first = await runCatchUp({ nowDate: new Date('2026-12-15T10:00:00Z'), db: fakeDb, runAutoDispatch });
      expect(first.settled).toBe(1);
      expect(first.ran).toBe(true);
      expect(updateCalls[0].status).toBe('failed');

      // Second tick on same ET day sees existing catch_up row -> refuses to retry in a loop
      runsRows = [{ triggered_by: 'cron', status: 'failed' }, { triggered_by: 'catch_up', status: 'failed' }];
      const second = await runCatchUp({ nowDate: new Date('2026-12-15T10:05:00Z'), db: fakeDb, runAutoDispatch });
      expect(second.ran).toBe(false);
      expect(runAutoDispatch).toHaveBeenCalledTimes(1);

      // Bounce guard refuses moving visit back onto a recently left date
      const bounceTrx = jest.fn(() => makeThenable(() => [
        { scheduled_service_id: 'svc-9', original_date: '2026-12-22', created_at: '2026-12-14T09:00:00Z' },
      ]));
      const refuse = (id, msg) => Object.assign(new Error(msg), { code: 'BOUNCE_BLOCKED', id });
      await expect(assertNotBouncingBack(
        bounceTrx,
        [{ id: 'svc-9', scheduled_date: '2026-12-24', window_start: '09:00' }],
        '2026-12-22',
        { bounceCooldownDays: 30 },
        refuse,
        new Date('2026-12-15T09:00:00Z'),
      )).rejects.toMatchObject({ code: 'BOUNCE_BLOCKED', id: 'svc-9' });
    });
  });

  // ── Job 4: Billing Closeout ───────────────────────────────────────────────
  describe('4. Billing closeout dirty-start faults', () => {
    function runBillingScenario({ lockBehavior, paymentsFirst, healthAlerts, billingDate = null }) {
      const paymentInserts = [];
      const chargeMonthly = jest.fn();
      const logAutopay = jest.fn();
      const sendChargeFailed = jest.fn();
      const sendCustomerMessage = jest.fn();

      const todayEt = etDateString(new Date());
      const customer = {
        id: 'cust-bill-1',
        first_name: 'Dirty',
        last_name: 'Start',
        phone: '+15550001234',
        monthly_rate: 89,
        waveguard_tier: 'Silver',
        billing_day: Number(todayEt.slice(8, 10)),
        autopay_enabled: true,
        billing_mode: 'monthly_dues',
        stripe_customer_id: 'cus_test_1',
        stripe_payment_method_id: 'pm_test_1',
        active: true,
        status: 'active',
        service_paused: false,
      };

      const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((fn) => { fn(); return 0; });
      let out;
      return jest.isolateModulesAsync(async () => {
        let paymentsCallIdx = 0;
        const dbMock = jest.fn((table) => {
          if (table === 'customers') return makeThenable(() => [customer], { first: jest.fn().mockResolvedValue(customer) });
          if (table === 'payments') {
            return makeThenable(() => [], {
              first: jest.fn(async () => (typeof paymentsFirst === 'function' ? paymentsFirst(paymentsCallIdx++) : paymentsFirst)),
              insert: jest.fn((row) => { paymentInserts.push(row); return Promise.resolve([1]); }),
            });
          }
          if (table === 'customer_health_alerts') {
            return makeThenable(() => [], {
              insert: jest.fn((row) => { healthAlerts.push(row); return Promise.resolve([1]); }),
            });
          }
          return makeThenable(() => []);
        });
        dbMock.schema = { hasTable: jest.fn().mockResolvedValue(true) };
        dbMock.fn = { now: () => new Date() };

        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/health-alert-insert', () => ({
          insertHealthAlert: (row) => dbMock('customer_health_alerts').insert(row),
        }));
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        jest.doMock('../services/autopay-log', () => ({ logAutopay }));
        jest.doMock('../services/twilio', () => ({ sendSms: jest.fn() }));
        jest.doMock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage }));
        jest.doMock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn(() => 'msg') }));
        jest.doMock('../routes/admin-sms-templates', () => ({ getTemplate: jest.fn().mockResolvedValue('Hi') }));
        jest.doMock('../services/payment-lifecycle-email', () => ({ sendChargeSuccess: jest.fn(), sendChargeFailed }));
        jest.doMock('../services/account-membership-email', () => ({}));
        jest.doMock('../services/billing-helpers', () => ({ isBillingDayMatch: jest.fn(() => true) }));
        jest.doMock('../services/stripe', () => ({ charge: jest.fn(), chargeOneTime: jest.fn(), chargeMonthly }));
        jest.doMock('../utils/customer-billing-lock', () => ({ withCustomerBillingLock: jest.fn(lockBehavior) }));

        const BillingCron = require('../services/billing-cron');
        const result = await BillingCron.processMonthlyBilling(billingDate ? { billingDate } : {});
        out = { result, paymentInserts, chargeMonthly, logAutopay, sendChargeFailed, sendCustomerMessage };
      }).then(() => out).finally(() => {
        timeoutSpy.mockRestore();
      });
    }

    test('4.1 double monthly tick / held collection lock defers durably without double-charging Stripe', async () => {
      const healthAlerts = [];
      const out = await runBillingScenario({
        lockBehavior: async () => {
          const err = new Error('held elsewhere');
          err.code = 'BILLING_CLAIM_HELD_ELSEWHERE';
          throw err;
        },
        paymentsFirst: null,
        healthAlerts,
      });

      expect(out.chargeMonthly).not.toHaveBeenCalled();
      expect(out.paymentInserts).toHaveLength(1);
      expect(out.paymentInserts[0].status).toBe('failed');
      expect(out.paymentInserts[0].next_retry_at).toBeTruthy();
      expect(healthAlerts).toHaveLength(1);
    });

    test('4.2 stale catch-up skips without charging when obligation was already collected', async () => {
      const healthAlerts = [];
      const out = await runBillingScenario({
        lockBehavior: async (_customerId, fn) => fn(),
        paymentsFirst: { id: 'pay-already-1', status: 'paid' },
        healthAlerts,
      });

      expect(out.chargeMonthly).not.toHaveBeenCalled();
      expect(out.logAutopay).toHaveBeenCalledWith('cust-bill-1', 'skipped_already_paid', { paymentId: 'pay-already-1' });
      expect(out.paymentInserts).toHaveLength(0);
    });

    test('4.3 crash-restart catch-up refuses re-charge and duplicate decline comms when prior failed attempt exists', async () => {
      const healthAlerts = [];
      const out = await runBillingScenario({
        lockBehavior: async (_customerId, fn) => fn(),
        paymentsFirst: (callIdx) => {
          // Call 0: findCollectedMonthlyPayment(paid/processing) -> null
          // Call 1: findCollectedMonthlyPayment(failed/refunded onOrAfter billingDate) -> prior failed attempt
          // Call 2+: monthlyAttemptHasRecovery queries -> null (bare failed row with no armed retry)
          if (callIdx === 0) return null;
          if (callIdx === 1) return { id: 'pay-failed-1', status: 'failed' };
          return null;
        },
        healthAlerts,
        billingDate: etDateString(new Date()),
      });

      expect(out.chargeMonthly).not.toHaveBeenCalled();
      expect(out.sendChargeFailed).not.toHaveBeenCalled();
      expect(out.sendCustomerMessage).not.toHaveBeenCalled();
      expect(out.logAutopay).toHaveBeenCalledWith('cust-bill-1', 'skipped_already_attempted', expect.objectContaining({
        paymentId: 'pay-failed-1',
        details: expect.objectContaining({ recovery_path: false }),
      }));
      expect(out.result.unresolvedCustomerIds).toContain('cust-bill-1');
    });
  });

  // ── Job 5: SMS & Call Intake ──────────────────────────────────────────────
  describe('5. SMS & call intake dirty-start faults', () => {
    test('5.1 duplicate Twilio MessageSid returns processable=false on ON CONFLICT DO NOTHING redelivery', async () => {
      await jest.isolateModulesAsync(async () => {
        const seen = new Set();
        const dbMock = jest.fn(() => {
          let pendingSid;
          const b = makeThenable(() => []);
          b.insert = jest.fn((row) => { pendingSid = row.twilio_sid; return b; });
          b.returning = jest.fn(async () => {
            if (seen.has(pendingSid)) return [];
            seen.add(pendingSid);
            return [{ twilio_sid: pendingSid }];
          });
          return b;
        });
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const { tryClaimInboundWebhook } = require('../services/messaging/inbound-dedupe');

        const first = await tryClaimInboundWebhook('SM_DUP_001', 'sms');
        const second = await tryClaimInboundWebhook('SM_DUP_001', 'sms');
        expect(first).toEqual({ processable: true, owned: true });
        expect(second).toEqual({ processable: false, owned: false });
      });
    });

    test('5.2 dedupe DB failure fails open with owned=false so sibling claims are never deleted, while owned errors release cleanly', async () => {
      await jest.isolateModulesAsync(async () => {
        const deleted = [];
        const returningMock = jest.fn()
          .mockRejectedValueOnce(new Error('transient db outage'))
          .mockResolvedValueOnce([{ twilio_sid: 'SM_OWNED_002' }]);
        const dbMock = jest.fn(() => {
          let whereSid;
          const b = makeThenable(() => []);
          b.insert = jest.fn(() => b);
          b.returning = returningMock;
          b.where = jest.fn((cond) => { whereSid = cond.twilio_sid; return b; });
          b.del = jest.fn(async () => { deleted.push(whereSid); return 1; });
          return b;
        });
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        const { tryClaimInboundWebhook, releaseInboundWebhook } = require('../services/messaging/inbound-dedupe');

        const failOpen = await tryClaimInboundWebhook('SM_SIBLING_001', 'sms');
        expect(failOpen).toEqual({ processable: true, owned: false });
        if (failOpen.owned) await releaseInboundWebhook('SM_SIBLING_001');
        expect(deleted).toEqual([]);

        const ownedClaim = await tryClaimInboundWebhook('SM_OWNED_002', 'sms');
        expect(ownedClaim).toEqual({ processable: true, owned: true });
        if (ownedClaim.owned) await releaseInboundWebhook('SM_OWNED_002');
        expect(deleted).toEqual(['SM_OWNED_002']);
      });
    });

    test('5.3 boot settlement only marks dead advisory-lock-free jobs deploy_interrupted, and concurrent call-recording claims return 409', async () => {
      await jest.isolateModulesAsync(async () => {
        const updates = [];
        const runningRows = [
          { job_name: 'dead-job', last_started_at: '2026-12-15T12:00:00Z', last_error: null },
          { job_name: 'live-pod-job', last_started_at: '2026-12-15T12:05:00Z', last_error: null },
        ];
        const dbMock = jest.fn(() => makeThenable(() => runningRows, {
          update: jest.fn((payload) => { updates.push(payload); return Promise.resolve(1); }),
        }));
        dbMock.raw = jest.fn(async (_sql, bindings) => ({
          rows: [{ held: bindings[0] === 'cron:live-pod-job' }],
        }));
        jest.doMock('../models/db', () => dbMock);
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

        const { settleDeadRunningJobs, DEPLOY_INTERRUPTED_STATUS, interruptCountFromError, DEAD_RUN_ERROR } = require('../utils/cron-lock');
        const settled = await settleDeadRunningJobs();
        expect(settled).toEqual(['dead-job']);
        expect(updates).toHaveLength(1);
        expect(updates[0].last_status).toBe(DEPLOY_INTERRUPTED_STATUS);
        expect(updates[0].last_duration_ms).toBeNull();
        expect(interruptCountFromError(DEAD_RUN_ERROR)).toBe(1);
        expect(interruptCountFromError(`${DEAD_RUN_ERROR} [interrupts=3]`)).toBe(3);
      });

      // Concurrent call-recording claim surfaces HTTP 409 instead of a false 200
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../models/db', () => jest.fn());
        jest.doMock('../config', () => ({ twilio: { accountSid: 'AC_test', authToken: 'auth_test' } }));
        jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
        jest.doMock('../services/call-recording-processor', () => ({
          processRecording: jest.fn().mockResolvedValue({ success: false, skipped: true, reason: 'already_processing' }),
        }));
        jest.doMock('../middleware/admin-auth', () => ({
          adminAuthenticate: (req, _res, next) => { req.technicianId = 'tech-1'; next(); },
          requireTechOrAdmin: (_req, _res, next) => next(),
          requireAdmin: (_req, _res, next) => next(),
        }));
        const express = require('express');
        const router = require('../routes/admin-call-recordings');
        const app = express();
        app.use(express.json());
        app.use('/admin/call-recordings', router);
        const server = app.listen(0);
        try {
          const base = `http://127.0.0.1:${server.address().port}`;
          const res = await fetch(`${base}/admin/call-recordings/process/CA${'1'.repeat(32)}`, { method: 'POST' });
          expect(res.status).toBe(409);
          const body = await res.json();
          expect(body).toMatchObject({ skipped: true, reason: 'already_processing' });
        } finally {
          await new Promise((r) => server.close(r));
        }
      });
    });
  });
});
