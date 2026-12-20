'use strict';

const {
  composeMorningOpsAuditEmail,
  runMorningOpsAuditEmail,
} = require('../services/morning-ops-audit-email');
const {
  shortName,
  _private: {
    checkMattLaunchWatch,
    checkParkedZelleNotices,
    checkPaymentsAndQuotes,
    checkHoldsPromisesComms,
    mapBriefHoldsAndPromises,
    dedupeUrgentCalls,
    dedupeOverduePromises,
    displayPersonName,
    shortPayerName,
    runCheck,
  },
} = require('../services/morning-ops-audit-checks');
const { _private: { composeNightlyAuditEmail } } = require('../services/auto-dispatch/nightly-audit-email');
const { filterActionableDraftRows } = require('../services/morning-ops-draft-filter');

const SAMPLE_DATE = new Date('2026-12-19T10:30:00Z'); // Sat Dec 19, 5:30 AM ET

function makeCheck(key, label, items = [], meta = {}, ok = true, error = null) {
  return { key, label, ok, error, items, meta };
}

describe('Morning Ops & Money Audit Email', () => {
  test('quiet day produces 3-line OK email with subject <= 45 chars', () => {
    const checks = [
      makeCheck('upcoming_prices', 'Prices'),
      makeCheck('holds_promises_comms', 'Holds', [], { oldestHold: null }),
    ];
    const out = composeMorningOpsAuditEmail({
      checks,
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(out.isQuiet).toBe(true);
    expect(out.subject).toMatch(/^OK · 0 new issues · /);
    expect(out.subject.length).toBeLessThanOrEqual(45);
    expect(out.text).toContain('Checks run: 2 of 2');
    expect(out.text).toContain('Auto-Dispatch email sent 4:41 AM ET');
    expect(out.html).not.toContain('<table');
  });

  test('Day-1 baseline surfaces urgent + top 3 standing and hides older standing in footer', () => {
    const standing = Array.from({ length: 6 }, (_, i) => ({
      key: `old-${i}`,
      bucket: 'office',
      title: `Old item ${i}`,
      detail: 'Standing backlog',
      dollarImpact: (i + 1) * 100,
      urgent48h: false,
      link: '/admin/invoices',
    }));
    const urgent = {
      key: 'urgent-1',
      bucket: 'adam',
      title: 'Price mismatch ($420)',
      detail: '2 underbilled',
      dollarImpact: 420,
      urgent48h: true,
      link: '/admin/dispatch',
    };
    const out = composeMorningOpsAuditEmail({
      checks: [makeCheck('upcoming_prices', 'Prices', [...standing, urgent])],
      isFriday: false,
      priorState: null,
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(out.surfacedCount).toBe(4); // 1 urgent + top 3 standing
    expect(out.oldBacklogCount).toBe(3);
    expect(out.text).toContain('ADAM DECIDES (1)');
    expect(out.text).toContain('OFFICE (VIRGINIA) DOES (3)');
    expect(out.text).toContain('Old backlog: 3 standing (Day-1 baseline saved)');
  });

  test('Day-2 delta suppresses previously seen non-urgent items and caps each bucket at 5', () => {
    const items = [
      { key: 'seen-old', bucket: 'adam', title: 'Old seen', detail: 'skip', dollarImpact: 900, urgent48h: false },
      ...Array.from({ length: 7 }, (_, i) => ({
        key: `new-adam-${i}`,
        bucket: 'adam',
        title: `New Adam ${i}`,
        detail: 'Needs decision',
        dollarImpact: 100,
        urgent48h: false,
      })),
    ];
    const out = composeMorningOpsAuditEmail({
      checks: [makeCheck('payments_and_quotes', 'Payments', items)],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: ['seen-old'] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(out.text).not.toContain('Old seen');
    expect(out.text).toContain('ADAM DECIDES (7)');
    expect(out.text).toContain('+2 more in portal');
    expect(out.oldBacklogCount).toBe(1);
  });

  test('broken check fails closed with CHECK BROKE subject and section', () => {
    const out = composeMorningOpsAuditEmail({
      checks: [
        makeCheck('upcoming_prices', 'Upcoming visit prices', [], {}, false, 'ECONNRESET'),
        makeCheck('ads_and_leads', 'Ads & leads'),
      ],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email: MISSING today',
      nowDate: SAMPLE_DATE,
    });
    expect(out.isQuiet).toBe(false);
    expect(out.brokenCount).toBe(1);
    expect(out.subject).toMatch(/^CHECK BROKE · 1 failed · /);
    expect(out.text).toContain('CHECK BROKE:');
    expect(out.text).toContain('Upcoming visit prices (ECONNRESET)');
    expect(out.text).toContain('Checks run: 1 of 2');
  });

  test('Friday email renders Friday Supplies Audit and Weekly Bell & Ads Hygiene', () => {
    const out = composeMorningOpsAuditEmail({
      checks: [
        makeCheck('friday_supplies_audit', 'Friday supplies', [], {
          lines: ['Friday sweep (2026-12-25): 4 SKU checks, 1 order rec(s), 0 skipped.', 'SiteOne run: no result.'],
        }),
        makeCheck('friday_bell_ads_hygiene', 'Weekly hygiene', [], {
          lines: ['Top quiet-72h expired bells (7d): ops_digest (12).'],
        }),
      ],
      isFriday: true,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: new Date('2026-12-25T10:30:00Z'),
    });
    expect(out.isQuiet).toBe(false);
    expect(out.text).toContain('FRIDAY SUPPLIES AUTO-ORDER AUDIT:');
    expect(out.text).toContain('SiteOne run: no result.');
    expect(out.text).toContain('WEEKLY BELL & ADS HYGIENE:');
  });

  test('runMorningOpsAuditEmail refuses non-internal recipients fail-closed', async () => {
    const sendOne = jest.fn();
    const res = await runMorningOpsAuditEmail({
      nowDate: SAMPLE_DATE,
      to: 'customer@example.com',
      alreadySentToday: async () => false,
      runChecks: async () => ({ checks: [makeCheck('upcoming_prices', 'Prices')], isFriday: false }),
      loadState: async () => ({ baselineDate: '2026-12-18', seenKeys: [] }),
      loadCrossCheck: async () => 'Auto-Dispatch email sent 4:41 AM ET',
      sendgrid: { isConfigured: () => true, sendOne },
    });
    expect(res.skipped).toBe('recipient');
    expect(sendOne).not.toHaveBeenCalled();
  });

  test('shortName strips full last name to initial for PII hygiene', () => {
    expect(shortName('Jane', 'Doe')).toBe('Jane D.');
    expect(shortName('Jane', '')).toBe('Jane');
    expect(shortName('', '')).toBe('Customer');
  });

  test('Matt launch watch is auto-quiet outside Jan 4–31, 2027', async () => {
    const raw = jest.fn();
    const res = await checkMattLaunchWatch({ raw }, SAMPLE_DATE);
    expect(res.meta.skipped).toBe('outside_window');
    expect(raw).not.toHaveBeenCalled();
  });

  test('Auto-Dispatch audit email includes 1-line Morning Ops cross-check when provided', () => {
    const composed = composeNightlyAuditEmail({
      todayEt: '2026-12-19',
      run: { status: 'completed', total_evaluated: 10, total_skipped: 0, total_failed: 0 },
      moves: [],
      failures: [],
      overlaps: [],
      splitVisits: [],
      morningOpsNote: 'Morning Ops email yesterday: sent 5:30 AM ET',
    });
    expect(composed.text).toContain('Morning Ops email yesterday: sent 5:30 AM ET');
    expect(composed.html).toContain('Morning Ops email yesterday: sent 5:30 AM ET');
  });

  test('checkParkedZelleNotices surfaces actionable rows with PII-safe payer names, stays quiet for anonymous personal transfers, stays Day-2 exempt, and flags truncated scans', async () => {
    expect(shortPayerName('Pat Doe')).toBe('Pat D.');
    expect(shortPayerName('Pat Middle Doe')).toBe('Pat D.');
    expect(shortPayerName('')).toBe('Unknown payer');

    // Silent personal transfers stay quiet (zero items, zero names leaked)
    const quiet = await checkParkedZelleNotices({}, SAMPLE_DATE, async () => ({
      totalParked: 2, actionableTotal: 0, actionableTruncated: false, actionable: [],
      silentUnlinkedCount: 2, scanTruncated: false, complete: true,
    }));
    expect(quiet.items).toEqual([]);
    expect(quiet.meta).toEqual({ totalParked: 2, silentUnlinkedCount: 2 });

    // Actionable row + scan truncation surfaces payer initial, exact dollars, age, hint, and survives Day-2 suppression
    const res = await checkParkedZelleNotices({}, SAMPLE_DATE, async () => ({
      totalParked: 3,
      actionableTotal: 2,
      actionableTruncated: true,
      actionable: [{
        id: 'notice-1',
        payerName: 'Pat Synthdoe',
        amountCents: 35000,
        daysParked: 17,
        openCandidateCount: 0,
        recentPaidZelle: {
          ambiguous: false,
          multiple_parked_notices: false,
          invoice_count: 1,
          total_paid_cents: 25000,
          open_balance_cents: 0,
          open_balance_complete: true,
        },
      }],
      silentUnlinkedCount: 1,
      scanTruncated: true,
      complete: false,
    }));
    expect(res.items).toHaveLength(3);
    expect(res.items[0]).toMatchObject({
      key: 'parked-zelle:notice-1',
      bucket: 'office',
      title: 'Parked Zelle: Pat S. · $350.00 (17d parked)',
      dollarImpact: 350,
      urgent48h: true,
      link: '/admin/invoices',
    });
    expect(res.items[0].title).not.toContain('Synthdoe');
    expect(res.items[0].detail).toContain('Recent unlinked Zelle paid (1 inv, $250.00); open balance $0.00');
    expect(res.items[1].title).toContain('1 more parked Zelle transfer waiting in Invoices');
    expect(res.items[2]).toMatchObject({ key: 'parked-zelle:scan-truncated', bucket: 'adam', urgent48h: true });

    // Day-2 delta still surfaces aged parked Zelle notice even when its key was seen on Day 1
    const day2 = composeMorningOpsAuditEmail({
      checks: [makeCheck('parked_zelle_review', 'Parked Zelle payments to review', [res.items[0]])],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: ['parked-zelle:notice-1'] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    expect(day2.isQuiet).toBe(false);
    expect(day2.surfacedCount).toBe(1);
    expect(day2.text).toContain('Parked Zelle: Pat S. · $350.00 (17d parked)');

    // Underlying summary errors fail closed through runCheck as CHECK BROKE
    const broken = await runCheck('parked_zelle_review', 'Parked Zelle payments to review', () => (
      checkParkedZelleNotices({}, SAMPLE_DATE, async () => { throw Object.assign(new Error('db down'), { code: 'ECONNRESET' }); })
    ));
    expect(broken.ok).toBe(false);
    expect(broken.error).toBe('ECONNRESET');
  });

  test('money-first display sort pins emergencies/complaints first, keeps overdue AR above $0 rows, and returns capped items next day', () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({
        key: `zero-urgent-${i}`,
        bucket: 'office',
        title: `Zero urgent ${i}`,
        detail: 'Routine follow-up',
        dollarImpact: 0,
        urgent48h: true,
      })),
      {
        key: 'overdue-ar',
        bucket: 'office',
        title: '13 invoices >7d past due ($3,387)',
        detail: 'Open Invoices to follow up on collections',
        dollarImpact: 3386.55,
        urgent48h: false,
      },
      {
        key: 'emergency-call',
        bucket: 'office',
        title: 'Emergency call: Pat S.',
        detail: 'After-hours emergency call (Dec 19)',
        dollarImpact: 0,
        urgent48h: true,
        priorityPin: true,
      },
    ];
    const day2 = composeMorningOpsAuditEmail({
      checks: [makeCheck('holds_promises_comms', 'Holds', items)],
      isFriday: false,
      priorState: { baselineDate: '2026-12-18', seenKeys: [] },
      autoDispatchNote: 'Auto-Dispatch email sent 4:41 AM ET',
      nowDate: SAMPLE_DATE,
    });
    const emergencyIdx = day2.text.indexOf('Emergency call: Pat S.');
    const arIdx = day2.text.indexOf('13 invoices >7d past due ($3,387)');
    const zeroIdx = day2.text.indexOf('Zero urgent 0');
    expect(emergencyIdx).toBeGreaterThan(-1);
    expect(arIdx).toBeGreaterThan(emergencyIdx);
    expect(zeroIdx).toBeGreaterThan(arIdx);
    // Items cut off past the 5-line cap stay unseen so they return on the next day
    expect(day2.allKeys).toContain('emergency-call');
    expect(day2.allKeys).toContain('overdue-ar');
    expect(day2.allKeys).not.toContain('zero-urgent-3');
    expect(day2.allKeys).not.toContain('zero-urgent-4');
  });

  test('urgent calls and promises resolve names, preserve unknown callers separately, and dedupe duplicate customer rows', () => {
    expect(displayPersonName({ first_name: 'Sam', last_name: 'Tester' })).toBe('Sam T.');
    expect(displayPersonName({ extracted_caller_name: 'Robin Sample' })).toBe('Robin S. (caller said)');
    expect(displayPersonName({})).toBe('Unknown caller');

    const mapped = mapBriefHoldsAndPromises({
      urgentCalls: [
        { id: 'c1', reason_code: 'prior_complaint_unresolved', created_at: '2026-12-18T19:50:00Z', resolved_customer_id: 'cust-1', first_name: 'Alex', last_name: 'Example' },
        { id: 'c2', reason_code: 'prior_complaint_unresolved', created_at: '2026-12-15T15:15:00Z', resolved_customer_id: 'cust-1', first_name: 'Alex', last_name: 'Example' },
        { id: 'c3', reason_code: 'after_hours_emergency', created_at: '2026-12-19T02:30:00Z', resolved_customer_id: null, extracted_caller_name: 'Jordan Demo' },
        { id: 'c4', reason_code: 'after_hours_emergency', created_at: '2026-12-19T03:30:00Z', resolved_customer_id: null, extracted_caller_name: null },
      ],
      overduePromises: [
        { id: 'p1', kind: 'send_estimate', created_at: '2026-12-10T18:00:00Z', effective_due_at: '2026-12-15T18:00:00Z', resolved_customer_id: 'cust-2', first_name: 'Taylor', last_name: 'Sample' },
        { id: 'p2', kind: 'send_estimate', created_at: '2026-12-12T18:00:00Z', effective_due_at: '2026-12-16T18:00:00Z', resolved_customer_id: 'cust-2', first_name: 'Taylor', last_name: 'Sample' },
        { id: 'p3', kind: 'callback', created_at: '2026-12-14T15:00:00Z', resolved_customer_id: null },
        { id: 'p4', kind: 'callback', created_at: '2026-12-15T15:00:00Z', resolved_customer_id: null },
      ],
    });
    const callItems = mapped.filter((i) => i.key.startsWith('urgent-call:'));
    expect(callItems).toHaveLength(3);
    expect(callItems[0]).toMatchObject({
      title: 'Complaint call: Alex E.',
      detail: 'Unresolved customer complaint (Dec 18) (+1 more)',
      priorityPin: true,
    });
    expect(callItems[1].title).toBe('Emergency call: Jordan D. (caller said)');
    expect(callItems[2].title).toBe('Emergency call: Unknown caller');

    const promItems = mapped.filter((i) => i.key.startsWith('overdue-promise:'));
    expect(promItems).toHaveLength(3);
    expect(promItems[0]).toMatchObject({
      title: 'Overdue Waves promise: Taylor S.',
      detail: 'Send estimate past due (Dec 15) (+1 more)',
    });
    expect(dedupeUrgentCalls([{ id: 'a', reason_code: 'quote_promised' }, { id: 'b', reason_code: 'quote_promised' }])).toHaveLength(2);
    expect(dedupeOverduePromises([{ id: 'a', kind: 'callback' }, { id: 'b', kind: 'callback' }])).toHaveLength(2);

    // 6+ office emergency/complaint calls NEVER starve a blocking commercial quote in Adam's section
    const sixOfficePlusCommercial = mapBriefHoldsAndPromises({
      urgentCalls: [
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `em-${i}`,
          reason_code: 'after_hours_emergency',
          created_at: '2026-12-19T02:00:00Z',
          resolved_customer_id: `cust-em-${i}`,
          first_name: `Caller${i}`,
          last_name: 'Test',
        })),
        {
          id: 'comm-1',
          reason_code: 'commercial_requires_quote',
          created_at: '2026-12-18T14:00:00Z',
          resolved_customer_id: 'cust-comm-1',
          first_name: 'Morgan',
          last_name: 'Biz',
        },
      ],
      overduePromises: [],
    });
    expect(sixOfficePlusCommercial.filter((i) => i.bucket === 'office')).toHaveLength(5);
    expect(sixOfficePlusCommercial.filter((i) => i.bucket === 'adam')).toHaveLength(1);
    expect(sixOfficePlusCommercial.find((i) => i.bucket === 'adam').title).toBe('Commercial quote: Morgan B.');
  });

  test('filterActionableDraftRows requires same property and same service, never hiding unrelated drafts or missing-address rows', () => {
    const catalog = [
      { id: 'svc-otp', service_key: 'one_time_pest_control', name: 'One-Time Pest', short_name: 'One-Time Pest', category: 'pest_control', billing_type: 'one_time' },
      { id: 'svc-term', service_key: 'termite_bait', name: 'Termite Bait', short_name: 'Termite', category: 'termite', billing_type: 'one_time' },
      { id: 'svc-lawn', service_key: 'lawn_care_6week', name: 'Lawn Care', short_name: 'Lawn', category: 'lawn_care', billing_type: 'recurring', frequency: 'every_6_weeks', visits_per_year: 9 },
    ];
    const mkEstData = (...items) => ({ result: { oneTime: { items } } });
    const drafts = [
      // Kept: customer completed a DIFFERENT service (one-time pest) at same property while Termite draft sits unsent
      { id: 'd-diff-svc', customer_id: 'c1', property_id: 'p1', address: '100 Main St, Bradenton, FL 34205', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'termite_bait', name: 'Termite Bait', price: 348 }), total: 348 },
      // Kept: customer completed same service at Property B while Property A draft sits unsent
      { id: 'd-diff-prop', customer_id: 'c2', property_id: 'pA', address: '100 Oak St, Bradenton, FL 34205', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 230 }), total: 230 },
      // Kept: sibling sent estimate has a MISSING address (must fail closed, never suppress)
      { id: 'd-missing-addr', customer_id: 'c3', property_id: null, address: '', customer_phone: '9415551111', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 220 }), total: 220 },
      // Kept: generic Waves Assessment (lawn_inspection) must NOT hide an unlinked lawn or termite draft
      { id: 'd-unrelated-assess', customer_id: 'c6', property_id: 'p6', address: '600 Bay St, Bradenton, FL 34205', created_at: '2026-12-16T12:00:00Z', estimate_data: { result: { recurring: { services: [{ service: 'lawn_care', name: 'Lawn Care', visitsPerYear: 9, perTreatment: 65 }] } } }, total: 585 },
      // Kept: pest-only sibling quote & pest-only completion must NOT hide a pest+termite BUNDLE draft (P1 #3)
      { id: 'd-partial-bundle', customer_id: 'c7', property_id: 'p7', address: '700 Gulf Dr, Sarasota, FL 34231', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 200 }, { service: 'termite_bait', name: 'Termite Bait', price: 350 }), total: 550 },
      // Kept: draft with unmapped custom line must NOT disappear when sibling only covers mapped pest line
      { id: 'd-unmapped-custom', customer_id: 'c8', property_id: 'p8', address: '800 Coral Way, Sarasota, FL 34231', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 200 }, { service: 'custom_misc_work', name: 'Custom Attic Work', price: 400 }), total: 600 },
      // Kept: blank-address draft with property_id must NOT be suppressed by an unstamped visit lacking property_id
      { id: 'd-blank-addr-prop', customer_id: 'c9', property_id: 'p9-second', address: '', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 225 }), total: 225 },
      // Kept: completed linked Waves Assessment must NOT suppress its unsent quote draft
      { id: 'd-done-assess', customer_id: 'c10', property_id: 'p10', address: '1000 Cove Rd, Bradenton, FL 34205', created_at: '2026-12-16T12:00:00Z', estimate_data: { scheduled_service_id: '22222222-2222-2222-2222-222222222222', result: { oneTime: { items: [{ service: 'termite_bait', name: 'Termite Bait', price: 420 }] } } }, total: 420 },
      // Kept: undelivered self-serve sibling or manual_accept without verified delivery must NOT suppress draft
      { id: 'd-undelivered-sib', customer_id: 'c11', property_id: 'p11', address: '1100 Palm Way, Sarasota, FL 34231', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 240 }), total: 240 },
      // Kept: draft with an unresolved quote-required termite line must NOT disappear after a pest-only completion
      { id: 'd-quote-req', customer_id: 'c12', property_id: 'p12', address: '1200 River Rd, Parrish, FL 34219', created_at: '2026-12-16T12:00:00Z', estimate_data: { result: { oneTime: { items: [{ service: 'one_time_pest_control', name: 'One-Time Pest', price: 210 }, { service: 'termite_bait', name: 'Termite Bait', quoteRequired: true, price: 0 }] } } }, total: 210 },
      // Suppressed: pre-draft booking linked via estimate_data.scheduled_service_id to upcoming Waves Assessment
      { id: 'd-predraft-linked', customer_id: 'c6', property_id: 'p6', address: '600 Bay St, Bradenton, FL 34205', created_at: '2026-12-16T12:00:00Z', estimate_data: { scheduled_service_id: '11111111-1111-1111-1111-111111111111', result: { oneTime: { items: [{ service: 'termite_bait', name: 'Termite Bait', price: 450 }] } } }, total: 450 },
      // Suppressed: genuine same-property + full-service verified delivered replacement estimate (created & delivered after draft)
      { id: 'd-dup-sent', customer_id: 'c4', property_id: 'p4', address: '400 Pine Rd, Sarasota, FL 34231', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 250 }), total: 250 },
      // Suppressed: genuine same-property + full-service completed one-time visit
      { id: 'd-done-same', customer_id: 'c5', property_id: 'p5', address: '500 Palm Ave, Parrish, FL 34219', created_at: '2026-12-16T12:00:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 210 }), total: 210 },
    ];
    const visits = [
      { id: 'v1', customer_id: 'c1', property_id: 'p1', service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z' },
      { id: 'v2', customer_id: 'c2', property_id: 'pB', service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z' },
      { id: 'v5', customer_id: 'c5', property_id: 'p5', service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z' },
      { id: '11111111-1111-1111-1111-111111111111', customer_id: 'c6', property_id: 'p6', service_key: 'lawn_inspection', service_type: 'Waves Assessment', is_upcoming_consultation: true, status: 'scheduled', scheduled_date: '2026-12-22', created_at: '2026-12-17T12:00:00Z' },
      { id: '22222222-2222-2222-2222-222222222222', customer_id: 'c10', property_id: 'p10', service_key: 'lawn_inspection', service_type: 'Waves Assessment', is_upcoming_consultation: false, status: 'completed', scheduled_date: '2026-12-17', created_at: '2026-12-16T13:00:00Z' },
      { id: 'v7', customer_id: 'c7', property_id: 'p7', service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z' },
      { id: 'v9', customer_id: 'c9', property_id: null, service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z', cust_address_line1: '900 Primary Ln', cust_city: 'Bradenton', cust_zip: '34205' },
      { id: 'v12', customer_id: 'c12', property_id: 'p12', service_id: 'svc-otp', service_key: 'one_time_pest_control', is_recurring: false, status: 'completed', created_at: '2026-12-17T12:00:00Z' },
    ];
    const siblings = [
      { id: 's-missing', customer_id: 'c3', property_id: null, address: '', customer_phone: '9415551111', created_at: '2026-12-17T12:00:00Z', handed_off_at: '2026-12-17T12:05:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 220 }) },
      { id: 's-diff-svc', customer_id: 'c1', property_id: 'p1', address: '100 Main St, Bradenton, FL 34205', created_at: '2026-12-17T12:00:00Z', handed_off_at: '2026-12-17T12:05:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 210 }) },
      { id: 's-partial', customer_id: 'c7', property_id: 'p7', address: '700 Gulf Dr, Sarasota, FL 34231', created_at: '2026-12-17T12:00:00Z', handed_off_at: '2026-12-17T12:05:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 200 }) },
      { id: 's-unmapped', customer_id: 'c8', property_id: 'p8', address: '800 Coral Way, Sarasota, FL 34231', created_at: '2026-12-17T12:00:00Z', handed_off_at: '2026-12-17T12:05:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 200 }) },
      { id: 's-undelivered', customer_id: 'c11', property_id: 'p11', address: '1100 Palm Way, Sarasota, FL 34231', created_at: '2026-12-17T12:00:00Z', accepted_at: '2026-12-17T12:05:00Z', price_locked_by: 'manual_accept', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 240 }) },
      { id: 's-dup', customer_id: 'c4', property_id: 'p4', address: '400 Pine Rd, Sarasota, FL 34231', created_at: '2026-12-17T12:00:00Z', handed_off_at: '2026-12-17T12:05:00Z', estimate_data: mkEstData({ service: 'one_time_pest_control', name: 'One-Time Pest', price: 250 }) },
    ];
    const kept = filterActionableDraftRows({ drafts, visits, siblings, serviceCatalog: catalog, todayEt: '2026-12-19' });
    expect(kept.map((d) => d.id)).toEqual(['d-diff-svc', 'd-diff-prop', 'd-missing-addr', 'd-unrelated-assess', 'd-partial-bundle', 'd-unmapped-custom', 'd-blank-addr-prop', 'd-done-assess', 'd-undelivered-sib', 'd-quote-req']);
  });

  test('checkPaymentsAndQuotes returns clean empty list when no priced drafts >24h exist', async () => {
    const calls = [];
    const mockConn = {
      raw: jest.fn((sql, bindings) => {
        calls.push({ sql, bindings });
        return Promise.resolve({ rows: [] });
      }),
    };
    const res = await checkPaymentsAndQuotes(mockConn, SAMPLE_DATE);
    expect(res.items).toEqual([]);
    expect(calls[0].sql).toMatch(/> 0/);
  });

  test('checkHoldsPromisesComms excludes activity feed, cancelled-root guards, and hot-quote nudges while labeling WDO holds', async () => {
    const calls = [];
    const mockConn = {
      raw: jest.fn((sql) => {
        calls.push(sql);
        if (calls.length === 1) return Promise.resolve({ rows: [{ id: 'h1', category: 'wdo', created_at: '2026-12-02T12:00:00Z' }] });
        return Promise.resolve({ rows: [{ cnt: 0 }] });
      }),
    };
    const res = await checkHoldsPromisesComms(mockConn, SAMPLE_DATE, { urgentCalls: [], overduePromises: [] });
    expect(res.meta.oldestHold.category).toBe('wdo');
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'feed', ''\) <> 'activity'/);
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'dedupeKey', ''\) NOT LIKE 'series-price-guard:cancelled-root:%'/);
    expect(calls[0]).toMatch(/COALESCE\(metadata->>'dedupeKey', ''\) NOT LIKE 'termite-quote-hot-unfollowed:%'/);
  });
});
