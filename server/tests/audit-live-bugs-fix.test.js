'use strict';

const retention = require('../services/admin-alert-retention');
const autoInventory = require('../services/procurement/auto-inventory-shadow');

describe('audit-live-bugs fixes (owner 2026-12-19)', () => {
  describe('Bug #2: quiet-72h shields regulatory, security, accepted-plan, and missed-call bells', () => {
    const now = new Date('2026-12-19T12:00:00Z');
    const oldTs = '2026-12-10T12:00:00Z';

    const makeSummary = () => ({
      expire: { total: 0, byCategory: {} },
      kept: { refreshed: 0 },
      held: { periodic: 0 },
    });

    test('exempts regulatory emails, security alerts, accepted recurring plan reviews, and missed calls', () => {
      const rows = [
        {
          id: 'reg-1',
          category: 'email_alert',
          title: 'Regulatory email from E-Verify',
          created_at: oldTs,
          metadata: { dedupeKey: 'email-regulatory:abc', triggerKey: 'regulatory_email_alert' },
        },
        {
          id: 'sec-1',
          category: 'system',
          title: 'Security alert: Railway',
          created_at: oldTs,
          metadata: { dedupeKey: 'api-alert-email-123' },
        },
        {
          id: 'plan-1',
          category: 'alert',
          title: 'Accepted recurring plan needs schedule review — Jane D.',
          created_at: oldTs,
          metadata: { dedupeKey: 'accepted-schedule:est-1:pest_control' },
        },
        {
          id: 'miss-1',
          category: 'missed_call',
          title: 'Missed call — unknown caller',
          created_at: oldTs,
          metadata: { triggerKey: 'customer_missed_call', doneWhen: 'caller_reached' },
        },
        {
          id: 'noise-1',
          category: 'alert',
          title: 'Schedule — check arrival',
          created_at: oldTs,
          metadata: { dedupeKey: 'arrival-check:1' },
        },
      ];

      const due = retention.planQuietPage(rows, now, makeSummary());
      expect(due.map((r) => r.id)).toEqual(['noise-1']);
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('missed_call');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('regulatory_email_alert');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('api-alert-email-');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('accepted-schedule:');
    });

    test('keeps a call request on an estimate past 72 quiet hours, but not a change request in the same category', () => {
      const rows = [
        { id: 'call-1', category: 'estimate_change_request', title: 'Call requested by Pat Sample', created_at: oldTs, metadata: { requestId: 'r1', buttons: { kind: 'call_back', items: [] } } },
        { id: 'change-1', category: 'estimate_change_request', title: 'Change request from Pat Sample', created_at: oldTs, metadata: { requestId: 'r2' } },
      ];
      expect(retention.planQuietPage(rows, now, makeSummary()).map((r) => r.id)).toEqual(['change-1']);
      const age31 = new Date(now.getTime() - 31 * 24 * 3600 * 1000).toISOString();
      expect(retention.judgeRow({ ...rows[0], created_at: age31 }, now)).toEqual({ expire: true, rule: 'age30' });
    });

    test('exempts low-rating reviews, re-service requests, stuck bookings, and new bid invites from quiet-72h while keeping age30 ceiling', () => {
      const rows = [
        { id: 'rev-1', category: 'review_low_rating', title: '1-star review', created_at: oldTs, metadata: { dedupeKey: 'review-low-rating:1' } },
        { id: 'res-1', category: 'schedule', title: 'Re-service booked', created_at: oldTs, metadata: { dedupeKey: 'reservice-booked:svc-1' } },
        { id: 'stk-1', category: 'estimate_stuck', title: 'Stuck booking', created_at: oldTs, metadata: { dedupeKey: 'estimate_stuck:est-1' } },
        { id: 'bid-1', category: 'lead', title: 'Review bid invite', created_at: oldTs, metadata: { dedupeKey: 'bid-desk:new:bid-1' } },
        { id: 'other-1', category: 'estimate_hot_view', title: 'Reading estimate again', created_at: oldTs, metadata: { dedupeKey: 'estimate_hot_view:est-2' } },
      ];
      const due = retention.planQuietPage(rows, now, makeSummary());
      expect(due.map((r) => r.id)).toEqual(['other-1']);
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('review_low_rating');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('estimate_stuck');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('reservice-booked:');
      expect(retention.KEEP_OPEN_CRITICAL_OPS_SQL).toContain('bid-desk:new:');
      // 30-day age30 ceiling stays intact for non-money shielded rows
      const age31 = new Date(now.getTime() - 31 * 24 * 3600 * 1000).toISOString();
      for (const r of rows.slice(0, 4)) {
        expect(retention.judgeRow({ ...r, created_at: age31 }, now)).toEqual({ expire: true, rule: 'age30' });
      }
    });
  });

  describe('Bug #3: auto-inventory records explicit skip reasons for missing/unapproved supply store', () => {
    test('branchSkipReason identifies missing_supply_store and unapproved_branch', () => {
      expect(autoInventory.branchSkipReason({
        decision: { recommendedContainers: 1, clampTripped: false },
        summary: { branchStoreId: null },
      })).toBe('missing_supply_store');

      expect(autoInventory.branchSkipReason({
        decision: { recommendedContainers: 1, clampTripped: false },
        summary: { branchStoreId: '999' },
      })).toBe('unapproved_branch');

      expect(autoInventory.branchSkipReason({
        decision: { recommendedContainers: 1, clampTripped: false },
        summary: { branchStoreId: '238' },
      })).toBeNull();

      expect(autoInventory.branchSkipReason({
        decision: { recommendedContainers: 0, clampTripped: false },
        summary: { branchStoreId: null },
      })).toBeNull();
    });

    test('buildShadowAlertCopy maps snake_case skip codes to plain English so breaksAlertRules keeps the body', () => {
      const copy = autoInventory.buildShadowAlertCopy({
        clampedCount: 0,
        liveMode: true,
        queuedOrders: [],
        skippedOrders: [{ reason: 'missing_supply_store' }],
        orderCount: 1,
        totalDollars: '0.00',
        scorecard: { actualBaseBuys: 0 },
      });
      expect(copy.why).toContain('missing store');
      expect(copy.why).not.toBe('Weekly inventory comparison logged.');
    });
  });

  describe('Bug #4: route-fill distinguishes staffed full workdays from unscheduled workdays', () => {
    const routeAreas = require('../services/ads/route-areas');
    const routeFill = require('../services/ads/route-fill');

    test('labels staffed days that are full as ok with 0 open stops instead of unscheduled', () => {
      const cap = routeAreas.evaluateLineCapacity14d({
        dates: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
        techIds: ['tech-1'],
        workDaysByTech: { 'tech-1': [1, 2, 3, 4] },
        limits: { weekday_limit: 12, saturday_limit: 8, sunday_limit: 5 },
        stops: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'].flatMap((date) => Array.from({ length: 11 }, () => ({ technicianId: 'tech-1', date, done: false }))),
      }, 'pest');
      expect(cap).toMatchObject({ status: 'ok', staffed_capacity: 44, open_stops: 0 });
      const dec = routeFill.decideRouteFill({
        campaign: { id: 'c-pest', budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 30 },
        line: 'pest',
        capacity: { ...cap, tick: '2026-12-21T12' },
        prevState: { lowStreak: 1, firstLowAt: '2026-12-21T15:00:00.000Z', firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' },
        now: new Date('2026-12-21T17:00:00.000Z'),
      });
      expect(dec).toMatchObject({ action: 'stop', budget_mode: 'stop', capacity_status: 'ok' });
    });

    test('keeps unscheduled when staffed_capacity is 0', () => {
      const cap = routeAreas.evaluateLineCapacity14d({
        dates: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
        techIds: ['tech-1'],
        lineOff: ['tech-1:general'],
        limits: { weekday_limit: 12, saturday_limit: 8, sunday_limit: 5 },
        stops: [],
      }, 'pest');
      expect(cap).toMatchObject({ status: 'unscheduled', staffed_capacity: 0, open_stops: 0 });
      const dec = routeFill.decideRouteFill({
        campaign: { id: 'c-pest', budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 30 },
        line: 'pest',
        capacity: { ...cap, tick: '2026-12-21T12' },
        prevState: { lowStreak: 1, firstLowAt: '2026-12-21T15:00:00.000Z', firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' },
        now: new Date('2026-12-21T17:00:00.000Z'),
      });
      expect(dec).toMatchObject({ action: 'stop', budget_mode: 'stop', capacity_status: 'unscheduled' });
    });
  });
});
