/**
 * Batch 2 — Unify 3 conflicting live portal rules without touching live ad spend:
 *  1) Internal truck-room reporting uses 12 stops/workday + real tech workdays,
 *     while live Google Ads budget pushes preserve legacy 8/5/2 caps.
 *  2) Customer health batch scoring, dashboard alerts, and admin health views
 *     scope strictly to live paying customers (CUSTOMER_STAGES) and scale
 *     service_gap / no_engagement thresholds to plan cadence (quarterly/annual).
 *  3) LeadScorer scores pre-sale leads on urgency, engagement, completeness,
 *     and Tech #2 pest route fit instead of existing monthly billing.
 */

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

describe('Batch 2 — Cadence-aware churn signals & live customer scoping', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('cadenceThresholdsForGapDays scales quarterly and annual plans while keeping monthly at 90d / 60d', () => {
    const { cadenceThresholdsForGapDays, resolveActiveCadenceGapDays } = require('../services/customer-health');

    expect(cadenceThresholdsForGapDays(null)).toEqual({ serviceGapDays: 90, engagementGapDays: 60 });
    expect(cadenceThresholdsForGapDays(30)).toEqual({ serviceGapDays: 90, engagementGapDays: 60 });
    expect(cadenceThresholdsForGapDays(60)).toEqual({ serviceGapDays: 90, engagementGapDays: 90 });
    expect(cadenceThresholdsForGapDays(90)).toEqual({ serviceGapDays: 120, engagementGapDays: 120 });
    expect(cadenceThresholdsForGapDays(360)).toEqual({ serviceGapDays: 405, engagementGapDays: 405 });

    // Picks shortest active non-cancelled recurring cadence on multi-plan accounts
    expect(resolveActiveCadenceGapDays([
      { status: 'cancelled', recurring_pattern: 'monthly' },
      { status: 'scheduled', recurring_pattern: 'quarterly' },
      { status: 'scheduled', recurring_pattern: 'annual' },
    ])).toBe(90);
  });

  test('detectChurnSignals does not false-flag a quarterly customer at day 91 or day 75, but flags past day 120', async () => {
    jest.doMock('../models/db', () => {
      const fn = jest.fn((table) => {
        if (table === 'customers') {
          return { where: () => ({ first: async () => ({ id: 'cust-q1', pipeline_stage: 'active_customer' }) }) };
        }
        return { where: () => ({ first: async () => null, limit: async () => [] }) };
      });
      fn.schema = { hasTable: jest.fn(async () => false) };
      return fn;
    });

    const { detectChurnSignals } = require('../services/customer-health');

    const healthyQuarterly = await detectChurnSignals('cust-q1', {
      overall: 78,
      scoreChange30d: 0,
      serviceDetails: { daysSinceLastService: 91, cadenceGapDays: 90, cancelledCount: 0, skippedCount: 0 },
      engagementDetails: { daysSinceLastContact: 75 },
      paymentDetails: { failedCount: 0 },
      satisfactionDetails: {},
    });
    expect(healthyQuarterly).toEqual([]);

    const overdueQuarterly = await detectChurnSignals('cust-q1', {
      overall: 68,
      scoreChange30d: 0,
      serviceDetails: { daysSinceLastService: 125, cadenceGapDays: 90, cancelledCount: 0, skippedCount: 0 },
      engagementDetails: { daysSinceLastContact: 125 },
      paymentDetails: { failedCount: 0 },
      satisfactionDetails: {},
    });
    expect(overdueQuarterly.map((s) => s.signal)).toEqual(['service_gap', 'no_engagement']);
  });

  test('scoreAllCustomers scopes strictly to whereLiveCustomer (CUSTOMER_STAGES)', async () => {
    const predicates = [];
    jest.doMock('../models/db', () => {
      const qb = {
        where: (...a) => { predicates.push(['where', ...a]); return qb; },
        whereNull: (...a) => { predicates.push(['whereNull', ...a]); return qb; },
        whereIn: (...a) => { predicates.push(['whereIn', ...a]); return qb; },
        select: async () => [],
      };
      const fn = jest.fn(() => qb);
      fn.schema = { hasTable: jest.fn(async () => false) };
      return fn;
    });

    const { scoreAllCustomers } = require('../services/customer-health');
    await scoreAllCustomers();

    expect(predicates).toContainEqual(['where', 'active', true]);
    expect(predicates).toContainEqual(['whereNull', 'deleted_at']);
    expect(predicates).toContainEqual(['whereIn', 'pipeline_stage', ['active_customer', 'won', 'at_risk']]);
  });

  test('loadActiveCadenceGapDays ignores lapsed historical annual series and keeps active ongoing/upcoming series', async () => {
    let probeCount = 0;
    jest.doMock('../models/db', () => {
      const fn = jest.fn(() => {
        const qb = {
          where: () => qb,
          whereNull: () => qb,
          whereNotIn: () => qb,
          whereRaw: () => qb,
          orWhere: () => qb,
          first: async () => {
            probeCount += 1;
            // First parent (lapsed annual) has no live upcoming visit; second parent (quarterly) has one
            return probeCount === 1 ? null : { id: 'upcoming-q1' };
          },
          then: (res, rej) => Promise.resolve([
            { id: 'parent-lapsed-annual', is_recurring: true, recurring_pattern: 'annual', recurring_ongoing: false, status: 'completed' },
            { id: 'parent-active-quarterly', is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: false, status: 'completed' },
          ]).then(res, rej),
        };
        return qb;
      });
      fn.schema = {
        hasTable: jest.fn(async () => true),
        hasColumn: jest.fn(async () => true),
      };
      return fn;
    });

    const { loadActiveCadenceGapDays } = require('../services/customer-health');
    expect(await loadActiveCadenceGapDays('cust-mixed')).toBe(90);

    // When ONLY the lapsed annual parent exists, cadenceGapDays falls back to null (90d/60d defaults)
    jest.resetModules();
    jest.doMock('../models/db', () => {
      const fn = jest.fn(() => {
        const qb = {
          where: () => qb,
          whereNull: () => qb,
          whereNotIn: () => qb,
          whereRaw: () => qb,
          orWhere: () => qb,
          first: async () => null,
          then: (res, rej) => Promise.resolve([
            { id: 'parent-lapsed-annual', is_recurring: true, recurring_pattern: 'annual', recurring_ongoing: false, status: 'completed' },
          ]).then(res, rej),
        };
        return qb;
      });
      fn.schema = {
        hasTable: jest.fn(async () => true),
        hasColumn: jest.fn(async () => true),
      };
      return fn;
    });
    const { loadActiveCadenceGapDays: loadLapsedOnly } = require('../services/customer-health');
    expect(await loadLapsedOnly('cust-lapsed')).toBeNull();
  });
});

describe('Batch 2 — Pre-sale LeadScorer vs existing customer scoring', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  function buildLeadDbMock({ customer, lead = null, estimates = [], inboundCount = 0 }) {
    let savedScore = null;
    const makeQb = (table) => {
      const qb = {
        where: () => qb,
        whereNull: () => qb,
        whereRaw: () => qb,
        orderBy: () => qb,
        select: () => qb,
        groupBy: async () => [],
        count: () => qb,
        first: async () => {
          if (table === 'customers') return customer;
          if (table === 'leads') return lead;
          if (table === 'sms_log') return { count: String(inboundCount) };
          return { count: '0' };
        },
        update: async (patch) => { savedScore = patch.lead_score; return 1; },
        then: (res, rej) => Promise.resolve(table === 'estimates' ? estimates : []).then(res, rej),
      };
      return qb;
    };
    const fn = jest.fn((table) => makeQb(table));
    return { fn, getSavedScore: () => savedScore };
  }

  test('scores a fresh recurring pest lead high and above an identical lawn-only lead', async () => {
    const now = new Date();
    const pestMock = buildLeadDbMock({
      customer: {
        id: 'lead-pest',
        pipeline_stage: 'new_lead',
        monthly_rate: 0,
        waveguard_tier: null,
        phone: '(941) 555-0101',
        email: 'pest@example.com',
        address_line1: '123 Main St',
        city: 'Bradenton',
        created_at: now,
      },
      lead: {
        service_interest: 'Quarterly Pest Control',
        urgency: 'soon',
        created_at: now,
      },
      estimates: [{ status: 'sent' }],
      inboundCount: 1,
    });
    jest.doMock('../models/db', () => pestMock.fn);
    let LeadScorer = require('../services/lead-scorer');
    const pestScore = await LeadScorer.calculateScore('lead-pest');
    expect(pestScore).toBeGreaterThanOrEqual(75);
    expect(pestMock.getSavedScore()).toBe(pestScore);

    jest.resetModules();
    const lawnMock = buildLeadDbMock({
      customer: {
        id: 'lead-lawn',
        pipeline_stage: 'new_lead',
        monthly_rate: 0,
        waveguard_tier: null,
        phone: '(941) 555-0102',
        email: 'lawn@example.com',
        address_line1: '124 Main St',
        city: 'Bradenton',
        created_at: now,
      },
      lead: {
        service_interest: 'Lawn Plugging',
        urgency: 'soon',
        created_at: now,
      },
      estimates: [{ status: 'sent' }],
      inboundCount: 1,
    });
    jest.doMock('../models/db', () => lawnMock.fn);
    LeadScorer = require('../services/lead-scorer');
    const lawnScore = await LeadScorer.calculateScore('lead-lawn');
    expect(pestScore).toBeGreaterThan(lawnScore);
  });
});

describe('Batch 2 — Reporting 12-stop truck room vs untouched live Google Ads caps', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('getCapacityForArea uses 12 stops + workDays in reporting mode even when ad_targets seeds max_services_per_tech=8', async () => {
    jest.doMock('../models/db', () => {
      const fn = jest.fn((table) => {
        if (table === 'ad_targets') return { first: async () => ({ max_services_per_tech: 8 }) };
        if (table === 'scheduled_services') {
          const q = { where: () => q, whereNotIn: () => q, count: () => q, first: async () => ({ count: '4' }) };
          return q;
        }
        return { first: async () => null };
      });
      return fn;
    });

    const BudgetManager = require('../services/ads/budget-manager');
    const spy = jest.spyOn(BudgetManager, 'getTechCountForArea').mockResolvedValue(1);

    // Saturday 2026-10-31: live push keeps 5 slots and does NOT force workDays:true
    const liveSat = await BudgetManager.getCapacityForArea('general', '2026-10-31');
    expect(liveSat.slots).toBe(5);
    expect(liveSat.totalSlots).toBe(8);
    expect(spy).toHaveBeenLastCalledWith('general', '2026-10-31');

    // Sunday 2026-11-01: live push keeps 2 slots
    const liveSun = await BudgetManager.getCapacityForArea('general', '2026-11-01');
    expect(liveSun.slots).toBe(2);

    // Saturday & Sunday in reporting mode: 12 slots per working tech, workDays:true
    const reportSat = await BudgetManager.getCapacityForArea('general', '2026-10-31', { reporting: true });
    expect(reportSat.slots).toBe(12);
    expect(reportSat.totalSlots).toBe(12);
    expect(spy).toHaveBeenLastCalledWith('general', '2026-10-31', { workDays: true });

    const reportSun = await BudgetManager.getCapacityForArea('general', '2026-11-01', { reporting: true });
    expect(reportSun.slots).toBe(12);
  });
});
