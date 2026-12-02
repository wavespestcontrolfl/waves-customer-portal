'use strict';

const http = require('http');
const express = require('express');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');

function makeChain(rows, spyLog = null) {
  const chain = {
    select: jest.fn(() => chain),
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
    whereRaw: jest.fn(() => chain),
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
    // 2026-12-01 is Tuesday; Monday is 2026-11-30, Thursday is 2026-12-03.
    expect(monThuRangeForDate('2026-12-01')).toEqual({
      startDate: '2026-11-30',
      endDate: '2026-12-03',
    });
  });

  it('counts distinct Tech #2 billable pest stops, graduation scoreboard, wins, and <=5 exceptions', async () => {
    const ssSpy = { whereNotIn: [], whereNull: [] };
    const notifSpy = { whereNotIn: [], whereNull: [] };
    const fakeDb = jest.fn((table) => {
      if (table === 'technicians') {
        return makeChain([
          { id: 1, name: 'Adam', role: 'admin', employment_status: 'active', field_dispatchable: true },
          { id: 2, name: 'Tech Two', role: 'technician', employment_status: 'active', field_dispatchable: true },
        ]);
      }
      if (table === 'scheduled_services') {
        return makeChain([
          { id: 10, visit_id: 'v1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control', scheduled_date: '2026-11-30' },
          { id: 11, visit_id: 'v1', customer_id: 'cust-1', service_type: 'Pest & Rodent Control', scheduled_date: '2026-11-30' }, // same visit_id -> 1 stop
          { id: 12, visit_id: 'v2', customer_id: 'cust-2', service_type: 'Mosquito Barrier Treatment', scheduled_date: '2026-12-01' },
          { id: 13, visit_id: 'v3', customer_id: 'cust-3', service_type: 'Monthly Lawn Care Service', scheduled_date: '2026-12-02', estimated_price: 90 }, // excluded lawn
          { id: 14, visit_id: 'v4', customer_id: 'cust-4', service_type: 'Pest Control Re-Service', scheduled_date: '2026-12-02', estimated_price: 0 }, // excluded always free
          { id: 16, visit_id: 'v6', customer_id: 'cust-6', service_type: 'Waves Assessment', scheduled_date: '2026-12-02', estimated_price: 0 }, // excluded unpriced consultation
          { id: 15, visit_id: 'v5', customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], service_type: 'Quarterly Pest Control', scheduled_date: '2026-12-03', estimated_price: 120 }, // excluded test
        ], ssSpy);
      }
      if (table === 'agent_runs') {
        return makeChain([
          { workflow_id: 'draft_invoice_auto_send', result: 'succeeded', source_run_id: '1' },
          { workflow_id: 'draft_invoice_auto_send', result: 'succeeded', source_run_id: '2' },
          { workflow_id: 'call_estimate_auto_send', result: 'errored', error_message: 'SMTP 500', link: '/admin/estimates', source_run_id: '3', started_at: '2026-11-30T14:00:00Z' },
        ]);
      }
      if (table === 'agent_decisions') {
        const rows = [];
        for (let i = 0; i < 50; i += 1) rows.push({ workflow: 'sms_suggest', detected_intent: 'THANK_YOU', status: 'accepted' }); // 50/50 = 100%
        for (let i = 0; i < 50; i += 1) rows.push({ workflow: 'sms_suggest', detected_intent: 'IGNORED_HEAVY', status: 'accepted' });
        for (let i = 0; i < 50; i += 1) rows.push({ workflow: 'sms_suggest', detected_intent: 'IGNORED_HEAVY', status: 'ignored' }); // 50/100 = 50%
        for (let i = 0; i < 113; i += 1) rows.push({ workflow: 'sms_suggest', detected_intent: 'BILLING_CHECK', status: 'accepted' });
        for (let i = 0; i < 6; i += 1) rows.push({ workflow: 'sms_suggest', detected_intent: 'BILLING_CHECK', status: 'corrected' }); // 113/119 = 94.95798% (rounds to 95 but NOT >=95%)
        rows.push({ workflow: 'sms_suggest', detected_intent: 'RESCHEDULE', status: 'accepted' });
        rows.push({ workflow: 'sms_suggest', detected_intent: 'RESCHEDULE', status: 'corrected' }); // 1/2 = 50%
        return makeChain(rows);
      }
      if (table === 'notifications') {
        return makeChain([
          { id: 1, title: 'Alert A', body: 'Check billing body', link: '/admin/billing', metadata: { severity: 'broken' }, created_at: '2026-12-01T10:00:00Z' },
          { id: 2, title: 'Alert B', body: 'Check route', link: '/admin/schedule', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T09:00:00Z' },
          { id: 3, title: 'Alert C', body: 'Check lead', link: '/admin/leads', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T08:00:00Z' },
          { id: 4, title: 'Alert D', body: 'Check estimate', link: '/admin/estimates', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T07:00:00Z' },
          { id: 5, title: 'Alert E', body: 'Extra alert', link: '/admin/invoices', metadata: { severity: 'needs-you' }, created_at: '2026-12-01T06:00:00Z' },
        ], notifSpy);
      }
      return makeChain([]);
    });

    const notifyAdmin = jest.fn(async () => ({ id: 901 }));
    jest.doMock('../services/notification-service', () => ({ notifyAdmin }));

    const { buildCeoBrief, postMorningCeoBrief } = require('../services/ceo-brief');
    const now = new Date('2026-12-01T12:10:00Z'); // 7:10 AM ET
    const brief = await buildCeoBrief({ database: fakeDb, now });

    expect(ssSpy.whereNotIn).toContainEqual(['status', ['cancelled', 'canceled', 'rescheduled', 'skipped']]);
    expect(notifSpy.whereNull).toContainEqual(['done_at']);

    expect(brief.briefDate).toBe('2026-12-01');
    expect(brief.yesterdayDate).toBe('2026-11-30');
    expect(brief.techNumber2.name).toBe('Tech Two');
    expect(brief.techNumber2.monThuPestStops).toBe(2);
    expect(brief.techNumber2.target).toBe(48);
    expect(brief.techNumber2.gapToTarget).toBe(46);

    expect(brief.yesterdayWins.totalRuns).toBe(3);
    expect(brief.yesterdayWins.totalSucceeded).toBe(2);
    expect(brief.yesterdayWins.totalErrored).toBe(1);

    const gratitude = brief.graduationScoreboard.find((g) => g.intent === 'THANK_YOU');
    const ignoredHeavy = brief.graduationScoreboard.find((g) => g.intent === 'IGNORED_HEAVY');
    const nearMiss = brief.graduationScoreboard.find((g) => g.intent === 'BILLING_CHECK');
    const reschedule = brief.graduationScoreboard.find((g) => g.intent === 'RESCHEDULE');
    expect(gratitude.reviewed).toBe(50);
    expect(gratitude.approvalPct).toBe(100);
    expect(gratitude.ready).toBe(true);
    expect(ignoredHeavy.reviewed).toBe(100);
    expect(ignoredHeavy.approvalPct).toBe(50);
    expect(ignoredHeavy.ready).toBe(false);
    expect(nearMiss.approvalPct).toBe(95);
    expect(nearMiss.ready).toBe(false);
    expect(reschedule.ready).toBe(false);

    // 1 errored run + 5 open alerts -> sliced cleanly to 5 exceptions, reading `body`
    expect(brief.exceptions).toHaveLength(5);
    expect(brief.exceptions[1].detail).toBe('Check billing body');

    // Runs through the REAL raiseAdminAlert helper to prove fyiRow: true reaches notifyAdmin
    const posted = await postMorningCeoBrief({ database: fakeDb, now });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [cat, headline, why, opts] = notifyAdmin.mock.calls[0];
    expect(cat).toBe('system');
    expect(headline).toContain('System');
    expect(why).toContain('Tech #2');
    expect(opts.dedupeKey).toBe('ceo-brief:2026-12-01');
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
});
