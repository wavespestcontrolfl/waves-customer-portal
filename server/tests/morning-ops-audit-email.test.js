'use strict';

const {
  composeMorningOpsAuditEmail,
  runMorningOpsAuditEmail,
} = require('../services/morning-ops-audit-email');
const {
  shortName,
  _private: { checkMattLaunchWatch },
} = require('../services/morning-ops-audit-checks');
const { _private: { composeNightlyAuditEmail } } = require('../services/auto-dispatch/nightly-audit-email');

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
});
