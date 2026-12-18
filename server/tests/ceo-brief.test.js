'use strict';

const http = require('http');
const express = require('express');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');

function makeChain(rows, spyLog = null) {
  const chain = {
    select: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereNotIn: jest.fn((...args) => {
      if (spyLog) spyLog.whereNotIn.push(args);
      return chain;
    }),
    whereIn: jest.fn(() => chain),
    whereNull: jest.fn((...args) => {
      if (spyLog) spyLog.whereNull.push(args);
      return chain;
    }),
    whereRaw: jest.fn((...args) => {
      if (spyLog) spyLog.whereRaw.push(args);
      return chain;
    }),
    distinct: jest.fn(() => chain),
    pluck: jest.fn(async () => rows),
    count: jest.fn(() => chain),
    groupBy: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('ceo-brief service and route', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it('computes Mon-Thu range for mid-week dates cleanly', () => {
    const { monThuRangeForDate } = require('../services/ceo-brief');
    expect(monThuRangeForDate('2026-12-01')).toEqual({
      startDate: '2026-11-30',
      endDate: '2026-12-03',
    });
  });

  it('resolves Tech #2 explicitly and never falls back to admin or arbitrary UUIDs', () => {
    const { pickTechNumber2 } = require('../services/ceo-brief');
    const admin = { id: 'admin-1', name: 'Adam', role: 'admin' };
    const techA = { id: 'tech-a', name: 'Alex', role: 'technician' };
    const techB = { id: 'tech-b', name: 'Blake', role: 'technician' };

    expect(pickTechNumber2([admin], {})).toEqual({ tech: null, seatStatus: 'unassigned' });
    expect(pickTechNumber2([admin, techA], {})).toEqual({ tech: techA, seatStatus: 'assigned' });
    expect(pickTechNumber2([admin, techA, techB], {})).toEqual({ tech: null, seatStatus: 'ambiguous' });
    expect(pickTechNumber2([admin, techA, techB], { CEO_BRIEF_TECH2_ID: 'tech-b' })).toEqual({ tech: techB, seatStatus: 'assigned' });
    expect(pickTechNumber2([admin, techA], { CEO_BRIEF_TECH2_ID: 'tech-b' })).toEqual({ tech: null, seatStatus: 'unassigned' });
  });

  it('counts Tech #2 pest stops, delegates graduation to sms-graduation, filters Activity alerts, and opts FYI bell in', async () => {
    const ssSpy = { whereNotIn: [], whereNull: [], whereRaw: [] };
    const notifSpy = { whereNotIn: [], whereNull: [], whereRaw: [] };
    const fakeDb = Object.assign(
      jest.fn((table) => {
        const key = typeof table === 'object' ? Object.values(table)[0] : String(table);
        if (key === 'technicians') {
          return makeChain([
            { id: 1, name: 'Adam', role: 'admin', employment_status: 'active', field_dispatchable: true },
            { id: 2, name: 'Tech Two', role: 'technician', employment_status: 'active', field_dispatchable: true },
          ]);
        }
        if (key === 'scheduled_services') {
          return makeChain([
            { id: 10, visit_id: 'v1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-11-30', estimated_price: 117 },
            { id: 11, visit_id: 'v1', customer_id: 'cust-1', service_type: 'Pest & Rodent Control', scheduled_date: '2026-11-30', estimated_price: 117 }, // same visit_id -> 1 stop
            { id: 12, visit_id: 'v2', customer_id: 'cust-2', service_type: 'Mosquito Barrier Treatment', scheduled_date: '2026-12-01', estimated_price: 99 },
            { id: 13, visit_id: 'v3', customer_id: 'cust-3', service_type: 'Monthly Lawn Care Service', scheduled_date: '2026-12-02', estimated_price: 90 }, // counted under all-services ruling
            { id: 14, visit_id: 'v4', customer_id: 'cust-4', service_type: 'Pest Control Re-Service', scheduled_date: '2026-12-02', estimated_price: 0 }, // excluded always free
            { id: 16, visit_id: 'v6', customer_id: 'cust-6', service_type: 'Waves Assessment', scheduled_date: '2026-12-02', estimated_price: 0 }, // excluded unpriced consultation
            { id: 15, visit_id: 'v5', customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-03', estimated_price: 120 }, // excluded test
          ], ssSpy);
        }
        if (key === 'agent_runs') {
          return makeChain([
            { workflow_id: 'draft_invoice_auto_send', result: 'succeeded', source_run_id: '1' },
            { workflow_id: 'draft_invoice_auto_send', result: 'succeeded', source_run_id: '2' },
            { workflow_id: 'call_estimate_auto_send', result: 'errored', error_message: 'SMTP 500', link: '/admin/estimates', source_run_id: '3', started_at: '2026-11-30T14:00:00Z' },
          ]);
        }
        if (key === 'sms_intent_modes') {
          return makeChain([
            { intent: 'THANK_YOU', mode: 'suggest' },
            { intent: 'JUDGE_BLOCKED', mode: 'suggest' },
            { intent: 'AUTO_BLOCKED', mode: 'auto_send' },
            { intent: 'AUTO_HEALTHY', mode: 'auto_send' },
          ]);
        }
        if (key === 'message_drafts') {
          return makeChain(['THANK_YOU', 'JUDGE_BLOCKED', 'AUTO_BLOCKED', 'AUTO_HEALTHY']);
        }
        if (key === 'agent_decisions') {
          return makeChain([
            { intent: 'THANK_YOU', status: 'accepted', prompt_version: 'v11', voice_profile_version: '3', count: 55 },
            // 55 accepted on JUDGE_BLOCKED passes volume count but must still stay ready:false when judge backstop fails
            { intent: 'JUDGE_BLOCKED', status: 'accepted', prompt_version: 'v11', voice_profile_version: '3', count: 55 },
            { intent: 'AUTO_BLOCKED', status: 'accepted', prompt_version: 'v11', voice_profile_version: '3', count: 5 },
            { intent: 'AUTO_HEALTHY', status: 'accepted', prompt_version: 'v11', voice_profile_version: '3', count: 55 },
          ]);
        }
        if (key === 'notifications') {
          return makeChain([
            { id: 1, title: 'Alert A', body: 'Check billing body', link: '/admin/billing', metadata: { severity: 'broken' }, created_at: '2026-12-01T10:00:00Z' },
            { id: 2, title: 'Alert B', body: 'Check route', link: '/admin/schedule', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T09:00:00Z' },
            { id: 3, title: 'Alert C', body: 'Check lead', link: '/admin/leads', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T08:00:00Z' },
            { id: 4, title: 'Alert D', body: 'Check estimate', link: '/admin/estimates', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T07:00:00Z' },
            { id: 5, title: 'Alert E', body: 'Extra alert', link: '/admin/invoices', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T06:00:00Z' },
          ], notifSpy);
        }
        return makeChain([]);
      }),
      { raw: jest.fn((sql) => sql) },
    );

    const realGraduation = jest.requireActual('../services/sms-graduation');
    jest.doMock('../services/sms-graduation', () => ({
      ...realGraduation,
      resolveCohortVersions: jest.fn(() => ['v11']),
      resolveVoiceProfilePin: jest.fn(async () => 3),
      computeReadiness: jest.fn(async ({ intents }) => {
        const m = new Map();
        for (const item of intents) {
          if (item.intent === 'THANK_YOU') {
            m.set(item.intent, { eligible: true, nextRung: 'auto_send', eligibleFor: 'auto_send', blockers: [] });
          } else if (item.intent === 'AUTO_BLOCKED') {
            m.set(item.intent, {
              eligible: true,
              nextRung: null,
              eligibleFor: null,
              blockers: [],
              autoSendHealth: { sendReady: false, blockers: ['Prompt cohort reset — rebuild judge samples.'] },
            });
          } else if (item.intent === 'AUTO_HEALTHY') {
            m.set(item.intent, {
              eligible: true,
              nextRung: null,
              eligibleFor: null,
              blockers: [],
              autoSendHealth: { sendReady: true, blockers: [] },
            });
          } else {
            m.set(item.intent, { eligible: false, nextRung: 'auto_send', eligibleFor: null, blockers: ['Needs 30 live judge-scored drafts before auto_send.'] });
          }
        }
        return m;
      }),
    }));

    const realNotifications = jest.requireActual('../services/notification-service');
    const notifyAdmin = jest.fn(async () => ({ id: 901 }));
    jest.doMock('../services/notification-service', () => ({
      _private: { excludeActivityOnlyFromBell: realNotifications._private.excludeActivityOnlyFromBell },
      notifyAdmin,
    }));

    const { buildCeoBrief, postMorningCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-01T12:10:00Z');
    const brief = await buildCeoBrief({ database: fakeDb, now });

    expect(ssSpy.whereNotIn).toContainEqual(['status', ['cancelled', 'canceled', 'rescheduled', 'skipped']]);
    expect(notifSpy.whereNull).toContainEqual(['done_at']);
    expect(notifSpy.whereRaw).toContainEqual(["COALESCE(metadata->>'feed', '') <> 'activity'"]);

    expect(brief.techNumber2.monThuPestStops).toBe(3);
    expect(brief.techNumber2.gapToTarget).toBe(45);

    const thankYou = brief.graduationScoreboard.find((g) => g.intent === 'THANK_YOU');
    const judgeBlocked = brief.graduationScoreboard.find((g) => g.intent === 'JUDGE_BLOCKED');
    const autoBlocked = brief.graduationScoreboard.find((g) => g.intent === 'AUTO_BLOCKED');
    const autoHealthy = brief.graduationScoreboard.find((g) => g.intent === 'AUTO_HEALTHY');
    expect(thankYou).toMatchObject({ reviewed: 55, approvalPct: 100, ready: true, eligibleFor: 'auto_send' });
    expect(judgeBlocked).toMatchObject({ reviewed: 55, approvalPct: 100, ready: false, eligibleFor: null });
    expect(autoBlocked).toMatchObject({
      mode: 'auto_send',
      ready: false,
      blockers: ['Prompt cohort reset — rebuild judge samples.'],
    });
    expect(autoHealthy).toMatchObject({ mode: 'auto_send', ready: true, blockers: [] });
    expect(brief.detailText).toContain('Graduation scoreboard: 2/4 intents meet readiness checks.');

    expect(brief.exceptions).toHaveLength(5);
    expect(brief.exceptions[1].detail).toBe('Check billing body');

    const posted = await postMorningCeoBrief({ database: fakeDb, now });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [cat, headline, why, opts] = notifyAdmin.mock.calls[0];
    expect(cat).toBe('system');
    expect(headline).toContain('System');
    expect(why).toContain('Tech #2');
    expect(opts.dedupeKey).toBe('ceo-brief:2026-12-01');
    expect(opts.bell).toBe(true);
    expect(opts.metadata.feed).toBe('activity');
    expect(posted.alert.id).toBe(901);
  });

  it('serves GET /api/admin/agents/ceo-brief with date validation via express + http', async () => {
    const pass = (_req, _res, next) => next();
    const buildCeoBrief = jest.fn(async ({ now }) => ({
      briefDate: now.toISOString().slice(0, 10),
      techNumber2: { monThuPestStops: 19, target: 48 },
    }));

    jest.doMock('../middleware/admin-auth', () => ({
      adminAuthenticate: pass,
      requireTechOrAdmin: pass,
      requireAdmin: pass,
    }));
    jest.doMock('../services/lead-statuses', () => ({ scopeToProspects: jest.fn() }));
    jest.doMock('../services/lead-attribution', () => ({}));
    jest.doMock('../services/agent-activity', () => ({}));
    jest.doMock('../services/model-switchboard', () => ({}));
    jest.doMock('../services/agent-control/hub-read', () => ({}));
    jest.doMock('../services/agent-control/run-index', () => ({}));
    jest.doMock('../services/model-discovery', () => ({}));
    jest.doMock('../services/intelligence-bar/ib-access', () => ({ ibFullAccess: jest.fn() }));
    jest.doMock('../services/ceo-brief', () => ({ buildCeoBrief }));

    const app = express();
    app.use('/api/admin/agents', require('../routes/admin-agents'));
    const server = await new Promise((resolve) => {
      const s = http.createServer(app);
      s.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address();
      const badRes = await fetch(`http://127.0.0.1:${port}/api/admin/agents/ceo-brief?date=not-a-date`);
      expect(badRes.status).toBe(400);

      const okRes = await fetch(`http://127.0.0.1:${port}/api/admin/agents/ceo-brief?date=2026-12-01`);
      expect(okRes.status).toBe(200);
      const body = await okRes.json();
      expect(body.techNumber2).toEqual({ monThuPestStops: 19, target: 48 });
      expect(buildCeoBrief).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('computes the 5 funnel lines (live answer + Marin, same-day quotes/stops, net recurring adds, callback % by tech)', async () => {
    jest.dontMock('../services/ceo-brief');
    jest.resetModules();
    const { buildCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-01T12:10:00.000Z'); // Dec 1 2026 7:10 AM ET
    const database = jest.fn((table) => {
      if (table === 'technicians') {
        return makeChain([
          { id: 't1', name: 'Adam', role: 'admin', is_assignable: true },
          { id: 't2', name: 'Jordan Lee', role: 'technician', is_assignable: true },
        ]);
      }
      if (table === 'call_log') {
        return makeChain([
          { id: 'c1', answered_by: 'human', answer_seconds: 6, source: 'twilio_voice' },
          { id: 'c2', answered_by: 'ai_agent', answer_seconds: null, source: 'voice_agent' },
          { id: 'c3', answered_by: 'voicemail', answer_seconds: null, source: 'twilio_voice' },
          { id: 'c4', answered_by: 'human', answer_seconds: 3, source: 'voice_relay_sandbox' },
        ]);
      }
      if (table === 'estimates') {
        return makeChain([
          { id: 'e1', customer_id: 'cust-1', source: 'manual', created_at: '2026-11-30T15:00:00.000Z', sent_at: '2026-11-30T19:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-30T19:00:00.000Z' } } },
          { id: 'e2', customer_id: 'cust-2', source: 'manual', created_at: '2026-11-29T15:00:00.000Z', sent_at: null, estimate_data: {} },
          { id: 'e3', customer_id: 'cust-3', source: 'plan_start', created_at: '2026-11-30T15:00:00.000Z', sent_at: '2026-11-30T15:05:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-30T15:05:00.000Z' } } },
          // Staff quote delivered same-day then resent next day stays same-day via deliveryState.firstDeliveredAt.
          { id: 'e5', customer_id: 'cust-5', source: 'manual', created_at: '2026-11-29T15:00:00.000Z', sent_at: '2026-11-30T15:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-29T19:00:00.000Z' } } },
          // Website quote texted same day via websiteLinkText.at counts as same-day delivery.
          { id: 'e6', customer_id: 'cust-6', source: 'manual', created_at: '2026-11-30T14:00:00.000Z', sent_at: null, estimate_data: { websiteLinkText: { at: '2026-11-30T14:15:00.000Z' } } },
          // Suppressed modern staff send: sent_at + deliveryState without firstDeliveredAt must NOT count as same-day sent.
          { id: 'e7', customer_id: 'cust-7', source: 'manual', created_at: '2026-11-30T15:00:00.000Z', sent_at: '2026-11-30T15:10:00.000Z', estimate_data: { deliveryState: { suppressed: true } } },
          // Undelivered self-serve quote must be ignored in same-day quotes.
          { id: 'e4', customer_id: 'cust-4', source: 'plan_restart', created_at: '2026-11-30T15:00:00.000Z', sent_at: '2026-11-30T15:05:00.000Z', estimate_data: {} },
        ]);
      }
      if (table === 'scheduled_services') {
        return makeChain([
          { id: 's1', customer_id: 'cust-1', technician_id: 't1', status: 'completed', scheduled_date: new Date('2026-11-29T00:00:00.000Z'), completed_at: '2026-11-29T18:00:00.000Z', service_type: 'Pest Control', is_callback: false },
          { id: 's2', customer_id: 'cust-2', technician_id: 't2', status: 'completed', scheduled_date: '2026-11-29', completed_at: '2026-11-29T18:00:00.000Z', service_type: 'Quarterly Pest', is_callback: false },
          // Completed without completed_at must not count as closed same day.
          { id: 's3', customer_id: 'cust-3', technician_id: 't2', status: 'completed', scheduled_date: '2026-11-30', completed_at: null, service_type: 'Pest Re-Service', is_callback: true },
          { id: 's4', customer_id: 'cust-4', technician_id: 't2', status: 'pending', scheduled_date: '2026-11-30', completed_at: null, service_type: 'Pest Control', is_callback: false },
        ]);
      }
      if (table === 'customers') {
        return makeChain([
          { id: 'cust-a', monthly_rate: '45.00', churn_mrr: null, member_since: '2026-11-15' },
          // Canceled under GATE_CANCEL_FLOW_V2 (monthly_rate/tier cleared, churn_mrr preserved).
          { id: 'cust-b', monthly_rate: '0', churn_mrr: '55.00', member_since: '2026-11-20' },
        ]);
      }
      if (table === 'activity_log') {
        return makeChain([
          // Longtime one-time customer starting recurring plan via estimate -> counted!
          { customer_id: 'cust-upgrade', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 49, priorQualifyingKeys: [], addOnPreservedRateBase: 0 }), created_at: '2026-11-30T16:00:00.000Z' },
          // Churned customer restarting plan via self-booking alignment -> counted!
          { customer_id: 'cust-restart', action: 'waveguard_plan_aligned', metadata: { updates: { active: true, pipeline_stage: 'active_customer', waveguard_tier: 'Bronze' } }, created_at: '2026-11-28T16:00:00.000Z' },
          // Existing active/paying member normalizing stage from at_risk/won -> NOT counted!
          { customer_id: 'cust-stage-norm', action: 'waveguard_plan_aligned', metadata: { updates: { pipeline_stage: 'active_customer' } }, created_at: '2026-11-29T16:00:00.000Z' },
          // Existing active_customer member backfilling missing monthly_rate/member_since without stage transition -> NOT counted!
          { customer_id: 'cust-repair', action: 'waveguard_plan_aligned', metadata: { updates: { monthly_rate: 49, member_since: '2025-01-01' } }, created_at: '2026-11-30T16:00:00.000Z' },
          // Established member accepting a same-family unpriced or grouped re-quote -> NOT counted!
          { customer_id: 'cust-requote', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 59, priorQualifyingKeys: ['pest_control'], addOnPreservedRateBase: 0 }), created_at: '2026-11-30T16:00:00.000Z' },
          // Established multi-plan member adding a second family -> NOT counted!
          { customer_id: 'cust-addon', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 99, priorQualifyingKeys: ['pest_control'], addOnPreservedRateBase: 49 }), created_at: '2026-11-30T16:00:00.000Z' },
          // Active member upgrading tier without stage activation -> NOT counted!
          { customer_id: 'cust-tier-up', action: 'waveguard_plan_aligned', metadata: { updates: { waveguard_tier: 'Silver' } }, created_at: '2026-11-30T16:00:00.000Z' },
          // One-time estimate acceptance ($0 monthly rate) -> NOT counted!
          { customer_id: 'cust-onetime', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 0, monthlyRate: 0, priorQualifyingKeys: [] }), created_at: '2026-11-30T16:00:00.000Z' },
        ]);
      }
      if (table === 'cancellation_cases') {
        return makeChain([
          // Portal cancel snapshot shape from server/routes/requests.js (tier_before + monthly_rate_before, NO outcome/waveguard_tier) -> counted in churn!
          { customer_id: 'cust-restart', scope: [], snapshot: JSON.stringify({ tier_before: 'Bronze', monthly_rate_before: 55 }), updated_at: '2026-11-10T16:00:00.000Z' },
          // Scoped partial cancellation still leaving Bronze -> NOT counted as whole-account churn!
          { customer_id: 'cust-partial', scope: ['lawn_care'], snapshot: { monthly_rate: 95, waveguard_tier: 'Silver', outcome: { tierBefore: 'Silver', tierAfter: 'Bronze' } }, updated_at: '2026-11-12T16:00:00.000Z' },
          // Nonmember zero-rate cancellations ('N/A' or 'One Time') -> NOT counted as recurring churn!
          { customer_id: 'cust-na', scope: [], snapshot: { tier_before: 'N/A', monthly_rate_before: 0 }, updated_at: '2026-11-13T16:00:00.000Z' },
          { customer_id: 'cust-onetime-cancel', scope: [], snapshot: { tier_before: 'One Time', monthly_rate_before: 0 }, updated_at: '2026-11-14T16:00:00.000Z' },
        ]);
      }
      return makeChain([]);
    });

    const brief = await buildCeoBrief({ database, now });
    expect(brief.funnelMetrics.liveAnswerPct7d).toEqual({ answered: 1, total: 3, marinHandled: 1, pct: 33 });
    expect(brief.funnelMetrics.sameDayQuoteSendPct7d).toEqual({ sentSameDay: 4, total: 6, pct: 67 });
    expect(brief.funnelMetrics.sameDayStopClosePct7d).toEqual({ closedSameDay: 2, total: 4, pct: 50 });
    expect(brief.funnelMetrics.netRecurringAdds30d).toEqual({ added: 4, churned: 3, net: 1 });
    expect(brief.funnelMetrics.callbackRateByTech30d).toEqual([
      { technicianId: 't2', name: 'Jordan Lee', callbacks: 1, completed: 2, pct: 50 },
      { technicianId: 't1', name: 'Adam', callbacks: 0, completed: 1, pct: 0 },
    ]);
    expect(brief.detailText).toContain('Live answer (7d): 33% (1/3) (1 Marin handled).');
    expect(brief.detailText).toContain('Same-day quotes sent (7d): 67% (4/6).');
    expect(brief.detailText).toContain('Same-day stops closed (7d): 50% (2/4).');
    expect(brief.detailText).toContain('Net recurring adds (30d): +1 (+4 added, -3 churned).');
    expect(brief.detailText).toContain('Callback rate by tech (30d): Jordan Lee 50% (1/2), Adam 0% (0/1).');
  });

  test('credits callbacks to the originating technician via callbackCreditByTechnician when GATE_CALLBACK_SOURCE_TECH=true', async () => {
    const prevGate = process.env.GATE_CALLBACK_SOURCE_TECH;
    process.env.GATE_CALLBACK_SOURCE_TECH = 'true';
    const mockCredit = jest.fn(async () => new Map([['t2', 1], ['t3', 1], ['t1', 0]]));
    try {
      jest.dontMock('../services/ceo-brief');
      jest.resetModules();
      jest.doMock('../services/callback-credit', () => ({ callbackCreditByTechnician: mockCredit }));
      const { buildCeoBrief } = require('../services/ceo-brief');
      const now = new Date('2026-12-01T12:10:00.000Z');
      const database = jest.fn((table) => {
        if (table === 'technicians') {
          return makeChain([
            { id: 't1', name: 'Adam', role: 'admin', is_assignable: true },
            { id: 't2', name: 'Jordan Lee', role: 'technician', is_assignable: true },
            { id: 't3', name: 'Tech Three', role: 'technician', is_assignable: true },
          ]);
        }
        if (table === 'scheduled_services') {
          return makeChain([
            { id: 's1', customer_id: 'cust-1', technician_id: 't1', status: 'completed', scheduled_date: '2026-11-28', completed_at: '2026-11-28T16:00:00Z', service_type: 'Pest Control', is_callback: false },
            // Adam performed this callback, but it corrects Jordan Lee's visit -> credited to Jordan via callbackCreditByTechnician!
            { id: 's2', customer_id: 'cust-2', technician_id: 't1', status: 'completed', scheduled_date: '2026-11-29', completed_at: '2026-11-29T16:00:00Z', service_type: 'Pest Re-Service', is_callback: true },
            { id: 's3', customer_id: 'cust-3', technician_id: 't2', status: 'completed', scheduled_date: '2026-11-27', completed_at: '2026-11-27T16:00:00Z', service_type: 'Quarterly Pest', is_callback: false },
            { id: 's4', customer_id: 'cust-4', technician_id: 't2', status: 'completed', scheduled_date: '2026-11-30', completed_at: '2026-11-30T16:00:00Z', service_type: 'Quarterly Pest', is_callback: false },
          ]);
        }
        return makeChain([]);
      });

      const brief = await buildCeoBrief({ database, now });
      expect(mockCredit).toHaveBeenCalledWith(database, expect.objectContaining({
        start: '2026-11-01',
        endDate: '2026-11-30',
        distinctVisits: true,
        performedSourcesOnly: true,
        excludeInternalTests: true,
      }));
      expect(brief.funnelMetrics.callbackRateByTech30d).toEqual([
        { technicianId: 't3', name: 'Tech Three', callbacks: 1, completed: 0, pct: null },
        { technicianId: 't2', name: 'Jordan Lee', callbacks: 1, completed: 2, pct: 50 },
        { technicianId: 't1', name: 'Adam', callbacks: 0, completed: 2, pct: 0 },
      ]);
      expect(brief.detailText).toContain('Callback rate by tech (30d): Tech Three n/a (1/0), Jordan Lee 50% (1/2), Adam 0% (0/2).');
    } finally {
      jest.dontMock('../services/callback-credit');
      if (prevGate === undefined) delete process.env.GATE_CALLBACK_SOURCE_TECH;
      else process.env.GATE_CALLBACK_SOURCE_TECH = prevGate;
    }
  });

  test('marks only a failing funnel metric unavailable while preserving healthy metrics', async () => {
    jest.dontMock('../services/ceo-brief');
    jest.resetModules();
    const { buildCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-01T12:10:00.000Z');
    const database = jest.fn((table) => {
      if (table === 'call_log') {
        const failChain = makeChain([]);
        failChain.then = (_res, rej) => Promise.reject(new Error('call_log timeout')).catch(rej);
        return failChain;
      }
      if (table === 'estimates') {
        return makeChain([
          { id: 'e1', customer_id: 'cust-1', source: 'manual', created_at: '2026-11-30T15:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-30T19:00:00.000Z' } } },
        ]);
      }
      return makeChain([]);
    });

    const brief = await buildCeoBrief({ database, now });
    expect(brief.funnelMetrics.liveAnswerPct7d).toEqual({ unavailable: true });
    expect(brief.funnelMetrics.sameDayQuoteSendPct7d).toEqual({ sentSameDay: 1, total: 1, pct: 100 });
    expect(brief.detailText).toContain('Live answer (7d): unavailable.');
    expect(brief.detailText).toContain('Same-day quotes sent (7d): 100% (1/1).');
  });

  test('treats member_since as fallback when durable start events exist and counts distinct transitions cleanly', async () => {
    jest.dontMock('../services/ceo-brief');
    jest.resetModules();
    const { buildCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-01T12:10:00.000Z');
    let customerCall = 0;
    const database = jest.fn((table) => {
      if (table === 'customers') {
        customerCall += 1;
        // First query is conversionRows (CONVERSION_DATE_SQL); second query is churnedRows (.whereNotNull('churned_at')).
        if (customerCall === 1) {
          return makeChain([
            // Bought one-time Nov 2 (member_since) and activated recurring Nov 25 (estimate_converted) -> 1 add (NOT 2)!
            { id: 'cust-onetime-to-plan', monthly_rate: '49.00', churn_mrr: null, member_since: '2026-11-02', churned_at: null },
            // Manual admin recurring conversion with no activity_log event -> fallback counts 1 add via member_since!
            { id: 'cust-admin-manual', monthly_rate: '59.00', churn_mrr: null, member_since: '2026-11-18', churned_at: null },
          ]);
        }
        return makeChain([]);
      }
      if (table === 'activity_log') {
        return makeChain([
          { customer_id: 'cust-onetime-to-plan', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 49, priorQualifyingKeys: [], addOnPreservedRateBase: 0 }), created_at: '2026-11-25T16:00:00.000Z' },
          // Distinct start Nov 2 + cancel Nov 10 + restart Nov 25 -> +2 added, -1 churned.
          { customer_id: 'cust-cycle', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 49, priorQualifyingKeys: [], addOnPreservedRateBase: 0 }), created_at: '2026-11-02T16:00:00.000Z' },
          { customer_id: 'cust-cycle', action: 'estimate_converted', metadata: JSON.stringify({ convertedMonthlyRate: 49, priorQualifyingKeys: [], addOnPreservedRateBase: 0 }), created_at: '2026-11-25T16:00:00.000Z' },
        ]);
      }
      if (table === 'cancellation_cases') {
        return makeChain([
          { customer_id: 'cust-cycle', scope: [], snapshot: JSON.stringify({ tier_before: 'Bronze', monthly_rate_before: 49 }), updated_at: '2026-11-10T16:00:00.000Z' },
        ]);
      }
      return makeChain([]);
    });

    const brief = await buildCeoBrief({ database, now });
    expect(brief.funnelMetrics.netRecurringAdds30d).toEqual({ added: 4, churned: 1, net: 3 });
  });

  test('postMorningCeoBrief stamps feed=activity with bell:true so Activity retains the brief even when category:system is silenced', async () => {
    let prefRows = [];
    const prefChain = () => {
      const base = makeChain(prefRows);
      base.join = jest.fn(() => base);
      return base;
    };
    jest.resetModules();
    jest.doMock('../models/db', () => Object.assign(jest.fn((table) => {
      if (table === 'notification_preferences') return prefChain();
      return makeChain([]);
    }), { raw: jest.fn((sql) => sql) }));
    const notifyAdmin = jest.fn(async () => ({ id: 902 }));
    jest.doMock('../services/notification-service', () => ({
      _private: { excludeActivityOnlyFromBell: (q) => q },
      notifyAdmin,
    }));
    const { postMorningCeoBrief } = require('../services/ceo-brief');
    const bellPolicy = require('../services/notification-bell-policy');

    const fakeDb = Object.assign(jest.fn(() => makeChain([])), { raw: jest.fn((sql) => sql) });
    await postMorningCeoBrief({ database: fakeDb, now: new Date('2026-12-02T12:10:00Z') });
    const [cat, , , opts] = notifyAdmin.mock.calls[0];
    expect(opts.bell).toBe(true);
    expect(opts.metadata.feed).toBe('activity');
    expect(await bellPolicy.bellAllowed({ category: cat, triggerKey: null, options: { bell: opts.bell } })).toBe(true);

    bellPolicy.clearOverrideCache();
    prefRows = [{ trigger_key: 'category:system', bell_enabled: false }];
    expect(await bellPolicy.bellAllowed({ category: cat, triggerKey: null, options: { bell: opts.bell } })).toBe(true);
  });

  test('includes yesterday phone-bell total and open count in brief and detailText', async () => {
    jest.dontMock('../services/ceo-brief');
    jest.resetModules();
    const { buildCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-02T12:10:00.000Z'); // Dec 2 7:10 AM ET -> yesterday = 2026-12-01
    const database = jest.fn((table) => {
      if (table === 'notifications') {
        return makeChain([
          { id: 'n-1', done_at: null },
          { id: 'n-2', done_at: '2026-12-01T19:00:00Z' },
          { id: 'n-3', done_at: null },
        ]);
      }
      return makeChain([]);
    });

    const brief = await buildCeoBrief({ database, now });
    expect(brief.bellCount).toEqual({ date: '2026-12-01', total: 3, open: 2 });
    expect(brief.detailText).toContain('Yesterday phone bells: 3 (2 still open).');
  });

  test('postMorningCeoBrief supersedes older open ceo-brief bells once today persists, and skips close when suppressed', async () => {
    jest.resetModules();
    const fakeDb = Object.assign(jest.fn(() => makeChain([])), { raw: jest.fn((sql) => sql) });
    const raiseAdminAlert = jest.fn()
      .mockResolvedValueOnce({ id: 'brief-today', deduped: false })
      .mockResolvedValueOnce({ id: 'brief-replay', deduped: true })
      .mockResolvedValueOnce({ id: null, suppressed: true });
    const openAdminAlertKeys = jest.fn(async () => [
      'ceo-brief:2026-12-07',
      'ceo-brief:2026-12-08',
      'ceo-brief:2026-12-09',
      'ceo-brief:2026-12-10',
    ]);
    const closeAdminAlertKeys = jest.fn(async () => 2);

    jest.doMock('../services/admin-alert-compose', () => ({ raiseAdminAlert }));
    jest.doMock('../services/admin-alert-episodes', () => ({ openAdminAlertKeys, closeAdminAlertKeys }));

    const { postMorningCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-09T12:10:00Z');
    await postMorningCeoBrief({ database: fakeDb, now });

    expect(openAdminAlertKeys).toHaveBeenCalledWith(fakeDb, 'ceo-brief:');
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(
      fakeDb,
      ['ceo-brief:2026-12-07', 'ceo-brief:2026-12-08'],
      'next_morning_replaces',
      { now, resolution: "A newer morning's CEO brief replaced it." },
    );

    // Replaying an earlier date must leave newer briefs open.
    openAdminAlertKeys.mockClear();
    closeAdminAlertKeys.mockClear();
    openAdminAlertKeys.mockResolvedValueOnce(['ceo-brief:2026-12-08', 'ceo-brief:2026-12-09']);
    await postMorningCeoBrief({ database: fakeDb, now: new Date('2026-12-08T12:10:00Z') });
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();

    openAdminAlertKeys.mockClear();
    closeAdminAlertKeys.mockClear();
    await postMorningCeoBrief({ database: fakeDb, now });
    expect(openAdminAlertKeys).not.toHaveBeenCalled();
    expect(closeAdminAlertKeys).not.toHaveBeenCalled();
  });
});
