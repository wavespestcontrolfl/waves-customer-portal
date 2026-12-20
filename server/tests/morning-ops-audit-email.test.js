'use strict';

const {
  composeMorningOpsAuditEmail,
  runMorningOpsAuditEmail,
} = require('../services/morning-ops-audit-email');
const {
  shortName,
  _private: { checkMattLaunchWatch, checkParkedZelleNotices, checkUnreadCriticalBells, shortPayerName, runCheck },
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

  test('checkUnreadCriticalBells flags both >3d critical bells and 24h unread quiet-72h urgent expirations', async () => {
    const raw = jest.fn()
      .mockResolvedValueOnce({ rows: [{ cnt: 2 }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 1, categories: ['review_low_rating'] }] });
    const res = await checkUnreadCriticalBells({ raw }, SAMPLE_DATE);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ key: 'unread-critical-bells:2', bucket: 'adam', urgent48h: true });
    expect(res.items[1]).toMatchObject({
      key: 'quiet-unread-critical:2026-12-19:1',
      bucket: 'adam',
      urgent48h: true,
      title: '1 unread urgent bell auto-expired (24h)',
      detail: 'Closed unread by quiet-72h: review_low_rating',
    });
    expect(raw.mock.calls[0][0]).toContain('review_low_rating');
    expect(raw.mock.calls[0][0]).toContain('reservice-booked:%');
    expect(raw.mock.calls[0][0]).toContain('bid-desk:new:%');
    expect(raw.mock.calls[1][0]).toContain("done_by = 'quiet-72h'");
    expect(raw.mock.calls[1][0]).toContain('read_at IS NULL');

    // Clean day: zero items when both counts are 0
    const rawClean = jest.fn()
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })
      .mockResolvedValueOnce({ rows: [{ cnt: 0, categories: null }] });
    expect((await checkUnreadCriticalBells({ raw: rawClean }, SAMPLE_DATE)).items).toEqual([]);
  });
});
