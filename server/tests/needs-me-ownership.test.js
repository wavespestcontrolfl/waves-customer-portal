'use strict';

jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/dashboard-alerts', () => ({ computeDashboardAlerts: jest.fn() }));
jest.mock('../services/notification-service', () => ({
  scopeAdminFeedToRole: jest.fn((q) => q),
  _private: { NOTIFICATION_VERSION_SQL: jest.requireActual('../services/notification-service')._private.NOTIFICATION_VERSION_SQL },
}));

const {
  STANDING_OWNERSHIP,
  PERSON_HOLD_REASONS,
  resolveStandingOwnership,
  resolveAlertDeadline,
} = require('../config/needs-me-ownership');
const { mapStanding, mapAlertRow } = require('../services/needs-me');

describe('needs-me AI default ownership and deadlines', () => {
  test('automatable standing checks default to AI ownership (either) with explicit SLA hours', () => {
    const checks = [
      ['leads_awaiting_contact', 1],
      ['estimate_drafts_unsent', 4],
      ['estimates_expiring', 4],
      ['ai_escalations_pending', 4],
      ['service_requests_new', 4],
      ['payments_failed_today', 24],
      ['stale_draft_invoices', 72],
      ['churn_at_risk', 168],
      ['customer_duplicates_review', 168],
    ];
    for (const [id, expectedSla] of checks) {
      const item = mapStanding({ id, count: 3, label: `Check ${id}`, href: '/admin/leads' });
      expect(item.who).toBe('either');
      expect(item.slaHours).toBe(expectedSla);
      expect(item.holdReason).toBeNull();
      expect(['escalate_to_person', 'auto_execute']).toContain(item.defaultAction);
    }
  });

  test('unknown standing checks default to AI ownership (either) and 24h SLA rather than person', () => {
    const item = mapStanding({ id: 'future_new_check', count: 1, label: 'New check', href: '/admin/schedule' });
    expect(item).toMatchObject({
      who: 'either',
      slaHours: 24,
      defaultAction: 'escalate_to_person',
      holdReason: null,
    });
  });

  test('short hold list stays with a person and engineering invariants go to claude', () => {
    const collections = mapStanding({ id: 'ar_overdue_60', count: 5, label: '5 invoices 60+ days overdue', href: '/admin/invoices' });
    expect(collections).toMatchObject({
      who: 'person',
      slaHours: 72,
      defaultAction: 'hold_for_person',
      holdReason: 'collections_service_stop',
    });
    expect(PERSON_HOLD_REASONS).toContain('collections_service_stop');
    expect(PERSON_HOLD_REASONS).toContain('termite_wdo_signoff');
    expect(PERSON_HOLD_REASONS).toContain('commercial_bid_proposal');
    expect(PERSON_HOLD_REASONS).toContain('weekly_email_proof');

    const pricingSweep = mapStanding({ id: 'admin_lawn_pricing_invariant_sweep', count: 2, label: '2 pricing drift', href: '/admin/pricing' });
    expect(pricingSweep).toMatchObject({
      who: 'claude',
      slaHours: 24,
      defaultAction: 'claude_runner',
      holdReason: null,
    });
  });

  test('orphaned portal escalations link to Portal tab and compute standing overdue deadlines', () => {
    const now = new Date('2026-11-28T20:00:00.000Z');
    const esc = mapStanding({
      id: 'ai_escalations_pending',
      count: 6,
      label: '6 pending portal chat escalations',
      href: '/admin/communications#tab=portal',
      oldestCreatedAt: '2026-11-28T14:00:00.000Z',
    }, now);
    expect(esc).toMatchObject({
      id: 'live:ai_escalations_pending',
      area: 'Comms',
      who: 'either',
      slaHours: 4,
      dueAt: '2026-11-28T18:00:00.000Z',
      overdue: true,
    });
  });

  test('human holds take precedence over stamped claude/either ownership and invalid huge slaHours falls back safely', () => {
    const now = new Date('2026-11-28T20:00:00.000Z');
    const disputeStampedClaude = mapAlertRow({
      id: 'd1', category: 'dispute', title: 'Dispute', body: 'Chargeback', link: '/admin/invoices',
      metadata: { area: 'Billing', severity: 'needs-you', who: 'claude', doneWhen: 'resolved', slaHours: 1e15 },
      created_at: '2026-11-28T10:00:00.000Z', read_at: null,
    }, now);
    expect(disputeStampedClaude).toMatchObject({
      who: 'person',
      defaultAction: 'hold_for_person',
      holdReason: 'refund_or_billing_dispute',
      slaHours: 24,
      dueAt: '2026-11-29T10:00:00.000Z',
      overdue: false,
    });

    const wdoStampedEither = mapAlertRow({
      id: 'w1', category: 'wdo_report', title: 'WDO report', body: 'Needs license signature', link: '/admin/schedule',
      metadata: { area: 'Schedule', severity: 'needs-you', who: 'either', doneWhen: 'signed' },
      created_at: '2026-11-28T10:00:00.000Z', read_at: null,
    }, now);
    expect(wdoStampedEither).toMatchObject({
      who: 'person',
      defaultAction: 'hold_for_person',
      holdReason: 'termite_wdo_signoff',
    });
  });

  test('engineering alerts with category newsletter (event_sources_unhealthy) stay with claude', () => {
    const now = new Date('2026-11-28T20:00:00.000Z');
    const engAlert = mapAlertRow({
      id: 'eng-news', category: 'newsletter', title: 'Event sources unhealthy', body: 'Feed failed', link: '/admin/agents',
      metadata: { area: 'System', severity: 'broken', who: 'claude', triggerKey: 'event_sources_unhealthy', doneWhen: 'healthy', subject: { type: 'check', id: 'events' } },
      created_at: '2026-11-28T10:00:00.000Z', read_at: null,
    }, now);
    expect(engAlert).toMatchObject({
      who: 'claude',
      defaultAction: 'claude_runner',
      holdReason: null,
    });
  });

  test('portal-inbox exports openChatScope and openRequestScope used by dashboard-alerts', () => {
    const portalInbox = require('../services/portal-inbox');
    expect(typeof portalInbox.openChatScope).toBe('function');
    expect(typeof portalInbox.openRequestScope).toBe('function');
  });

  test('aggregate standing buckets stay escalate_to_person rather than falsely claiming auto_execute', () => {
    for (const id of ['estimate_drafts_unsent', 'payments_failed_today', 'inventory_unit_review', 'estimates_expiring']) {
      expect(resolveStandingOwnership(id).defaultAction).toBe('escalate_to_person');
    }
  });

  test('alert rows compute dueAt, overdue, and holdReason deterministically', () => {
    const now = new Date('2026-11-28T20:00:00.000Z');
    const overdueLead = mapAlertRow({
      id: 'a1', category: 'new_lead', title: 'New lead', body: 'Email inquiry', link: '/admin/leads',
      metadata: { area: 'Leads', severity: 'needs-you', who: 'either', doneWhen: 'contacted', subject: { type: 'lead', id: 'l-1' } },
      created_at: '2026-11-28T18:00:00.000Z', read_at: null,
    }, now);
    expect(overdueLead).toMatchObject({
      slaHours: 1,
      dueAt: '2026-11-28T19:00:00.000Z',
      overdue: true,
      defaultAction: 'escalate_to_person',
      holdReason: null,
    });

    const freshEstimate = mapAlertRow({
      id: 'a2', category: 'estimate', title: 'Draft quote', body: 'Ready', link: '/admin/estimates',
      metadata: { area: 'Estimates', severity: 'needs-you', who: 'either', doneWhen: 'sent', subject: { type: 'estimate', id: 'e-1' } },
      created_at: '2026-11-28T19:00:00.000Z', read_at: null,
    }, now);
    expect(freshEstimate).toMatchObject({
      slaHours: 4,
      dueAt: '2026-11-28T23:00:00.000Z',
      overdue: false,
    });

    const newsletter = resolveAlertDeadline({
      area: 'Content', category: 'newsletter', who: 'person',
      metadata: { triggerKey: 'newsletter_proof_approval' },
      createdAt: '2026-11-28T19:00:00.000Z', now,
    });
    expect(newsletter).toMatchObject({
      holdReason: 'weekly_email_proof',
      defaultAction: 'hold_for_person',
    });

    const skippedNewsletter = resolveAlertDeadline({
      area: 'Content', category: 'newsletter', who: 'either',
      metadata: { triggerKey: 'newsletter_autopilot_skipped' },
      createdAt: '2026-11-28T19:00:00.000Z', now,
    });
    expect(skippedNewsletter.holdReason).toBeNull();

    expect(Object.keys(STANDING_OWNERSHIP).length).toBeGreaterThanOrEqual(20);
    expect(resolveStandingOwnership('ar_overdue_60').who).toBe('person');
  });
});
